const ExcelJS = require('exceljs');

const erpProductExportColumns = [
  ['Estado', 'status'], ['Código ERP', 'erpCode'], ['Nombre ERP', 'erpName'],
  ['Precio referencial ERP', 'erpPrice'], ['Presente en ERP', 'presentInErp'],
  ['Estado de vinculación', 'linkStatus'], ['Última sincronización ERP', 'erpSyncedAt'],
  ['ID producto web', 'webProductId'], ['Código ERP-Web', 'webCode'],
  ['Nombre web', 'webName'], ['Precio referencial web', 'webPrice'],
  ['Descripción web', 'webDescription'], ['Categoría web', 'webCategory'],
  ['Unidad web', 'webUnit'], ['Imagen web', 'webImage'],
  ['Activo en web', 'webActive'], ['Creado en web', 'webCreatedAt'],
  ['Actualizado en web', 'webUpdatedAt'],
];

const peruDateKeys = new Set(['erpSyncedAt', 'webCreatedAt', 'webUpdatedAt']);
const peruDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Lima',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function toPeruExcelDate(value) {
  if (value == null || value === '') return value;
  const timestamp = value instanceof Date ? new Date(value) : (() => {
    const text = String(value).trim();
    const normalized = text.includes('T') ? text : text.replace(' ', 'T');
    const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(normalized);
    return new Date(hasTimezone ? normalized : `${normalized}Z`);
  })();
  if (Number.isNaN(timestamp.getTime())) {
    throw new TypeError(`Fecha inválida para exportación: ${value}`);
  }
  const parts = Object.fromEntries(peruDateFormatter.formatToParts(timestamp)
    .filter(({ type }) => type !== 'literal')
    .map(({ type, value: partValue }) => [type, Number(partValue)]));
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second));
}

function styleWorksheetHeader(worksheet) {
  worksheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  worksheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF193D84' } };
}

async function createErpProductsWorkbook(products, { categories = [], units = [] } = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Costa Grande';
  const worksheet = workbook.addWorksheet('Productos');
  worksheet.columns = erpProductExportColumns.map(([header, key]) => ({
    header,
    key,
    width: Math.min(36, Math.max(16, header.length + 3)),
    style: key.includes('Price')
      ? { numFmt: '#,##0.00' }
      : peruDateKeys.has(key) ? { numFmt: 'dd/mm/yyyy hh:mm:ss' } : {},
  }));
  worksheet.addRows(products.map((product) => Object.fromEntries(
    Object.entries(product).map(([key, value]) => [key, peruDateKeys.has(key) ? toPeruExcelDate(value) : value]),
  )));
  worksheet.views = [{ state: 'frozen', ySplit: 1 }];
  worksheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, products.length + 1), column: erpProductExportColumns.length },
  };
  styleWorksheetHeader(worksheet);

  const attributesWorksheet = workbook.addWorksheet('Atributos');
  attributesWorksheet.columns = [
    { header: 'Categorías web disponibles', key: 'category', width: 36 },
    { header: 'Unidades web disponibles', key: 'unit', width: 30 },
  ];
  const attributeCount = Math.max(categories.length, units.length);
  attributesWorksheet.addRows(Array.from({ length: attributeCount }, (_, index) => ({
    category: categories[index] || '',
    unit: units[index] || '',
  })));
  attributesWorksheet.views = [{ state: 'frozen', ySplit: 1 }];
  attributesWorksheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, attributeCount + 1), column: 2 },
  };
  styleWorksheetHeader(attributesWorksheet);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

module.exports = { createErpProductsWorkbook, erpProductExportColumns };
