import "dotenv/config";
import cors from "cors";
import express from "express";
import multer from "multer";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { pool, mapVehicle } from "./db.js";
import authRouter from "./routes/auth.js";

const app = express();
const port = Number(process.env.PORT || 4000);
const uploadDir = path.resolve(process.env.UPLOAD_DIR || "./uploads");

fs.mkdirSync(uploadDir, { recursive: true });

app.use(cors({ origin: process.env.FRONTEND_ORIGIN || "http://localhost:5173" }));
app.use(express.json());
app.use("/api/auth", authRouter);
app.use("/uploads", express.static(uploadDir));

const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (_req, file, cb) => {
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, `${Date.now()}-${Math.round(Math.random() * 1e9)}-${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { files: 12, fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith("image/")),
});

const vehicleSchema = z.object({
  marca: z.string().min(1),
  modelo: z.string().min(1),
  ano: z.coerce.number().int().min(1900).max(new Date().getFullYear() + 1),
  kilometraje: z.coerce.number().int().min(0),
  precioCompra: z.coerce.number().min(0),
  gastosMecanica: z.coerce.number().min(0).default(0),
  gastosEstetica: z.coerce.number().min(0).default(0),
  otrosGastos: z.coerce.number().min(0).default(0),
  margenDeseado: z.coerce.number().min(0).max(100).default(10),
  aceptaPermuta: z
    .union([z.boolean(), z.string()])
    .transform((v) => v === true || v === "true"),
});

async function photosFor(vehicleId: number) {
  const result = await pool.query(
    `
    SELECT 
      id,
      filename,
      original_name AS "originalName",
      url,
      created_at AS "createdAt"
    FROM vehicle_photos
    WHERE vehicle_id = $1
    ORDER BY id
    `,
    [vehicleId]
  );

  return result.rows;
}

async function getVehicle(id: number) {
  const result = await pool.query("SELECT * FROM vehicles WHERE id = $1", [id]);
  const row = result.rows[0];

  if (!row) return null;

  const photos = await photosFor(id);
  return mapVehicle(row, photos);
}

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.get("/api/vehiculos", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim().toLowerCase();
    const order = String(req.query.order || "reciente");

    const orderSql: Record<string, string> = {
      reciente: "id DESC",
      "precio-asc":
        "(precio_compra + gastos_mecanica + gastos_estetica + otros_gastos) * (1 + margen / 100) ASC",
      "precio-desc":
        "(precio_compra + gastos_mecanica + gastos_estetica + otros_gastos) * (1 + margen / 100) DESC",
      "ano-desc": "ano DESC",
    };

    const result = await pool.query(
      `
      SELECT *
      FROM vehicles
      WHERE ($1 = '' OR LOWER(marca) LIKE $2 OR LOWER(modelo) LIKE $2)
      ORDER BY ${orderSql[order] || orderSql.reciente}
      `,
      [q, `%${q}%`]
    );

    const vehicles = await Promise.all(
      result.rows.map(async (row) => mapVehicle(row, await photosFor(row.id)))
    );

    res.json(vehicles);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al obtener vehículos" });
  }
});

app.get("/api/vehiculos/:id", async (req, res) => {
  try {
    const vehicle = await getVehicle(Number(req.params.id));

    if (!vehicle) {
      return res.status(404).json({ error: "Vehículo no encontrado" });
    }

    res.json(vehicle);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al obtener vehículo" });
  }
});

app.post("/api/vehiculos", upload.array("fotos"), async (req, res) => {
  const parsed = vehicleSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Datos inválidos",
      details: parsed.error.flatten(),
    });
  }

  const v = parsed.data;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `
      INSERT INTO vehicles (
        marca,
        modelo,
        ano,
        kilometraje,
        precio_compra,
        gastos_mecanica,
        gastos_estetica,
        otros_gastos,
        margen,
        acepta_permuta
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      RETURNING id
      `,
      [
        v.marca,
        v.modelo,
        v.ano,
        v.kilometraje,
        v.precioCompra,
        v.gastosMecanica,
        v.gastosEstetica,
        v.otrosGastos,
        v.margenDeseado,
        v.aceptaPermuta,
      ]
    );

    const vehicleId = result.rows[0].id;

    for (const file of (req.files as Express.Multer.File[] | undefined) || []) {
      await client.query(
        `
        INSERT INTO vehicle_photos (
          vehicle_id,
          filename,
          original_name,
          url
        )
        VALUES ($1,$2,$3,$4)
        `,
        [vehicleId, file.filename, file.originalname, `/uploads/${file.filename}`]
      );
    }

    await client.query("COMMIT");

    const createdVehicle = await getVehicle(vehicleId);
    res.status(201).json(createdVehicle);
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(error);
    res.status(500).json({ error: "Error al crear vehículo" });
  } finally {
    client.release();
  }
});

app.put("/api/vehiculos/:id", upload.array("fotos"), async (req, res) => {
  const id = Number(req.params.id);

  const existingVehicle = await getVehicle(id);

  if (!existingVehicle) {
    return res.status(404).json({ error: "Vehículo no encontrado" });
  }

  const parsed = vehicleSchema.safeParse(req.body);

  if (!parsed.success) {
    return res.status(400).json({
      error: "Datos inválidos",
      details: parsed.error.flatten(),
    });
  }

  const v = parsed.data;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      `
      UPDATE vehicles
      SET 
        marca = $1,
        modelo = $2,
        ano = $3,
        kilometraje = $4,
        precio_compra = $5,
        gastos_mecanica = $6,
        gastos_estetica = $7,
        otros_gastos = $8,
        margen = $9,
        acepta_permuta = $10,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $11
      `,
      [
        v.marca,
        v.modelo,
        v.ano,
        v.kilometraje,
        v.precioCompra,
        v.gastosMecanica,
        v.gastosEstetica,
        v.otrosGastos,
        v.margenDeseado,
        v.aceptaPermuta,
        id,
      ]
    );

    for (const file of (req.files as Express.Multer.File[] | undefined) || []) {
      await client.query(
        `
        INSERT INTO vehicle_photos (
          vehicle_id,
          filename,
          original_name,
          url
        )
        VALUES ($1,$2,$3,$4)
        `,
        [id, file.filename, file.originalname, `/uploads/${file.filename}`]
      );
    }

    await client.query("COMMIT");

    const updatedVehicle = await getVehicle(id);
    res.json(updatedVehicle);
  } catch (error) {
    await client.query("ROLLBACK");
    console.error(error);
    res.status(500).json({ error: "Error al actualizar vehículo" });
  } finally {
    client.release();
  }
});

app.delete("/api/vehiculos/:id", async (req, res) => {
  const id = Number(req.params.id);

  try {
    const photos = await photosFor(id);

    const result = await pool.query("DELETE FROM vehicles WHERE id = $1", [id]);

    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Vehículo no encontrado" });
    }

    for (const photo of photos) {
      fs.rm(path.join(uploadDir, photo.filename), { force: true }, () => {});
    }

    res.status(204).send();
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al eliminar vehículo" });
  }
});

app.post("/api/vehiculos/:id/publicacion", async (req, res) => {
  try {
    const vehicle = await getVehicle(Number(req.params.id));

    if (!vehicle) {
      return res.status(404).json({ error: "Vehículo no encontrado" });
    }

    const texto = `${vehicle.marca} ${vehicle.modelo} ${vehicle.ano}
${vehicle.kilometraje.toLocaleString("es-UY")} km
Precio: USD ${vehicle.precioSugerido.toLocaleString("en-US")}
${vehicle.aceptaPermuta ? "Acepta permuta." : "No acepta permuta."}`;

    res.json({ texto, vehiculo: vehicle });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Error al generar publicación" });
  }
});

app.listen(port, () => {
  console.log(`API escuchando en http://localhost:${port}`);
});