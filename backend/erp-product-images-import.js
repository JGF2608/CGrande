const yauzl = require('yauzl');

const maximumImageBytes = 5 * 1024 * 1024;
const maximumArchiveImages = 10000;
const maximumExpandedBytes = 250 * 1024 * 1024;

function importError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function normalizeNumericCode(value) {
  return String(value || '').replace(/\D/g, '');
}

function imageType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function openArchive(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, zipFile) => {
      if (error) reject(importError('No se pudo abrir el ZIP de imágenes.'));
      else resolve(zipFile);
    });
  });
}

function readEntry(zipFile, entry) {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(importError('No se pudo leer una imagen del ZIP.'));
        return;
      }

      const chunks = [];
      let size = 0;
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > maximumImageBytes) {
          stream.destroy(importError('Cada imagen del ZIP debe pesar como máximo 5 MB.'));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('error', reject);
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
  });
}

async function parseProductImagesArchive(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer.subarray(0, 2).toString() !== 'PK') {
    throw importError('El archivo no parece ser un ZIP válido.');
  }

  const zipFile = await openArchive(buffer);
  return new Promise((resolve, reject) => {
    const images = [];
    const seenCodes = new Set();
    let expandedBytes = 0;
    let finished = false;

    const fail = (error) => {
      if (finished) return;
      finished = true;
      zipFile.close();
      reject(error);
    };

    zipFile.on('error', () => fail(importError('El ZIP está dañado o no se pudo leer.')));
    zipFile.on('end', () => {
      if (finished) return;
      finished = true;
      if (!images.length) {
        reject(importError('El ZIP no contiene imágenes con nombres numéricos válidos.'));
        return;
      }
      resolve(images);
    });
    zipFile.on('entry', async (entry) => {
      if (entry.fileName.endsWith('/') || entry.fileName.endsWith('\\')) {
        zipFile.readEntry();
        return;
      }

      const filename = entry.fileName.split(/[\\/]/).pop();
      const match = filename.match(/^(\d+)\.(png|jpe?g|webp)$/i);
      if (!match) {
        fail(importError(`El archivo «${filename}» debe llamarse solo con el número del código ERP y tener formato PNG, JPG o WebP.`));
        return;
      }
      if (entry.generalPurposeBitFlag & 1) {
        fail(importError('No se permiten archivos ZIP cifrados.'));
        return;
      }
      if (entry.uncompressedSize > maximumImageBytes) {
        fail(importError(`La imagen «${filename}» supera el máximo permitido de 5 MB.`));
        return;
      }

      const numericCode = match[1];
      if (seenCodes.has(numericCode)) {
        fail(importError(`Hay más de una imagen para el código numérico ${numericCode}. Deja solo un archivo por producto.`));
        return;
      }
      seenCodes.add(numericCode);
      expandedBytes += entry.uncompressedSize;
      if (expandedBytes > maximumExpandedBytes) {
        fail(importError('El contenido descomprimido del ZIP supera el máximo permitido de 250 MB.'));
        return;
      }
      if (images.length >= maximumArchiveImages) {
        fail(importError(`El ZIP supera el máximo de ${maximumArchiveImages} imágenes.`));
        return;
      }

      try {
        const content = await readEntry(zipFile, entry);
        const extension = match[2].toLowerCase().replace('jpeg', 'jpg');
        if (imageType(content) !== extension) {
          fail(importError(`El contenido de «${filename}» no coincide con su extensión.`));
          return;
        }
        images.push({ numericCode, filename, extension, content });
        zipFile.readEntry();
      } catch (error) {
        fail(error.statusCode ? error : importError(`No se pudo leer «${filename}» del ZIP.`));
      }
    });

    zipFile.readEntry();
  });
}

module.exports = { parseProductImagesArchive, normalizeNumericCode };
