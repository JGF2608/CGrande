const ExcelJS = require('exceljs');

const maximumImportRows = 10000;
const importHeaders = {
  id: 'id producto web',
  description: 'descripción web',
  category: 'categoría web',
  unit: 'unidad web',
  image: 'imagen web',
  active: 'activo en web',
};

function importError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function readCellText(cell, rowNumber, header) {
  const value = cell.value;
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && ('formula' in value || 'sharedFormula' in value)) {
    throw importError(`Fila ${rowNumber}: no se permiten fórmulas en la columna «${header}».`);
  }
  if (typeof value === 'object' && Array.isArray(value.richText)) {
    return value.richText.map((item) => item.text || '').join('').trim();
  }
  if (typeof value === 'object' && typeof value.text === 'string') return value.text.trim();
  throw importError(`Fila ${rowNumber}: valor no válido en la columna «${header}».`);
}

function parseActiveValue(value, rowNumber) {
  const normalized = value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  if (['si', 'sí', 'yes', 'true', '1'].includes(normalized)) return true;
  if (['no', 'false', '0'].includes(normalized)) return false;
  throw importError(`Fila ${rowNumber}: «Activo en web» debe ser Sí o No.`);
}

async function parseErpProductsWorkbook(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.subarray(0, 2).toString() !== 'PK') {
    throw importError('El archivo no parece ser un Excel .xlsx válido.');
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw importError('No se pudo leer el Excel. Usa el archivo .xlsx exportado desde esta sección.');
  }

  const worksheet = workbook.getWorksheet('Productos');
  if (!worksheet) throw importError('El Excel debe incluir la hoja «Productos».');
  if (worksheet.rowCount > maximumImportRows + 1) {
    throw importError(`El Excel supera el máximo de ${maximumImportRows} filas de productos.`);
  }

  const headerRow = worksheet.getRow(1);
  const headerIndexes = new Map();
  for (let column = 1; column <= headerRow.cellCount; column += 1) {
    const header = String(headerRow.getCell(column).text || '').trim().toLocaleLowerCase('es-PE');
    if (!header) continue;
    if (headerIndexes.has(header)) throw importError(`El encabezado «${header}» está duplicado.`);
    headerIndexes.set(header, column);
  }
  for (const header of Object.values(importHeaders)) {
    if (!headerIndexes.has(header)) throw importError(`Falta la columna «${header}» en la hoja «Productos».`);
  }

  const updates = [];
  const seenIds = new Set();
  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    const values = Object.fromEntries(Object.entries(importHeaders).map(([field, header]) => [
      field,
      readCellText(row.getCell(headerIndexes.get(header)), rowNumber, header),
    ]));
    const hasEditableValues = ['description', 'category', 'unit', 'image', 'active']
      .some((field) => values[field] !== '');

    if (!values.id) {
      if (hasEditableValues) {
        throw importError(`Fila ${rowNumber}: completa «ID producto web» para actualizar un producto existente.`);
      }
      continue;
    }

    const id = Number(values.id);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw importError(`Fila ${rowNumber}: «ID producto web» debe ser un entero positivo.`);
    }
    if (seenIds.has(id)) throw importError(`Fila ${rowNumber}: el ID de producto ${id} aparece más de una vez.`);
    seenIds.add(id);

    const update = { id, rowNumber };
    if (values.description) update.description = values.description;
    if (values.category) update.category = values.category;
    if (values.unit) update.unit = values.unit;
    if (values.image) update.image = values.image;
    if (values.active) update.active = parseActiveValue(values.active, rowNumber);
    if (Object.keys(update).length > 2) updates.push(update);
  }

  return updates;
}

module.exports = { parseErpProductsWorkbook };
