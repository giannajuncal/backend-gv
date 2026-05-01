import pg from "pg";

const { Pool } = pg;

export const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

export function mapVehicle(row: any, photos: any[] = []) {
  const precioBase =
    Number(row.precio_compra) +
    Number(row.gastos_mecanica || 0) +
    Number(row.gastos_estetica || 0) +
    Number(row.otros_gastos || 0);

  const precioSugerido = precioBase * (1 + Number(row.margen || 0) / 100);

  return {
    id: row.id,
    marca: row.marca,
    modelo: row.modelo,
    ano: row.ano,
    kilometraje: row.kilometraje,
    precioCompra: Number(row.precio_compra),
    gastosMecanica: Number(row.gastos_mecanica),
    gastosEstetica: Number(row.gastos_estetica),
    otrosGastos: Number(row.otros_gastos),
    margenDeseado: Number(row.margen),
    aceptaPermuta: row.acepta_permuta,
    precioSugerido,
    fotos: photos,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}