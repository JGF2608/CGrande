const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');
const { hashPassword, verifyPassword } = require('./passwords');
const { sourceDirectory, dataDirectory, databasePath, uploadsDirectory } = require('./rutas_datos');

const database = new DatabaseSync(databasePath);
// Ubica las imágenes y archivos cargados fuera del código de la aplicación.
const mediaRoot = uploadsDirectory;
database.exec('PRAGMA foreign_keys = ON;');
const schemaSql = fs.readFileSync(path.join(sourceDirectory, 'esquema.sql'), 'utf8');

function tableDefinition(tableName) { return database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName)?.sql || ''; }
function tableColumns(tableName) { return new Set(database.prepare(`PRAGMA table_info(${tableName})`).all().map((column) => column.name)); }

// Unifica las credenciales de ventas con las demás cuentas y conserva sus datos laborales en un perfil.
function migrateNormalizedUsers() {
  const usersDefinition = tableDefinition('usuarios');
  if (!usersDefinition) return;
  const hasLegacySalesUsers = Boolean(tableDefinition('usuarios_ventas'));
  const supportsSalesRole = usersDefinition.includes("'ventas'");
  if (!hasLegacySalesUsers && supportsSalesRole) return;

  const backupPath = path.join(dataDirectory, 'mvp_catalogo.pre-user-normalization.db');
  if (fs.existsSync(databasePath) && !fs.existsSync(backupPath)) fs.copyFileSync(databasePath, backupPath);

  database.exec('PRAGMA foreign_keys = OFF;');
  database.exec('BEGIN IMMEDIATE');
  try {
    if (!supportsSalesRole) {
      const userColumns = tableColumns('usuarios');
      const passwordChangeExpression = userColumns.has('requiere_cambio_contrasena') ? 'requiere_cambio_contrasena' : '0';
      database.exec(`
        CREATE TABLE usuarios_normalizados (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          id_cliente INTEGER,
          correo TEXT NOT NULL UNIQUE,
          contrasena_hash TEXT NOT NULL,
          rol TEXT NOT NULL CHECK (rol IN ('administracion', 'cliente', 'ventas')),
          requiere_cambio_contrasena INTEGER NOT NULL DEFAULT 0 CHECK (requiere_cambio_contrasena IN (0, 1)),
          activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
          fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (id_cliente) REFERENCES clientes(id)
        );
        INSERT INTO usuarios_normalizados (id, id_cliente, correo, contrasena_hash, rol, requiere_cambio_contrasena, activo, fecha_creacion)
        SELECT id, id_cliente, correo, contrasena_hash, rol, ${passwordChangeExpression}, activo, fecha_creacion FROM usuarios;
        DROP TABLE usuarios;
        ALTER TABLE usuarios_normalizados RENAME TO usuarios;
      `);
    }

    database.exec(`
      CREATE TABLE IF NOT EXISTS perfiles_ventas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        id_usuario INTEGER NOT NULL UNIQUE,
        nombre TEXT NOT NULL,
        codigo_usuario TEXT NOT NULL UNIQUE,
        telefono TEXT NOT NULL,
        numero_documento TEXT NOT NULL,
        fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (id_usuario) REFERENCES usuarios(id) ON DELETE CASCADE
      );
    `);

    if (hasLegacySalesUsers) {
      const salesColumns = tableColumns('usuarios_ventas');
      const passwordChangeExpression = salesColumns.has('requiere_cambio_contrasena') ? 'requiere_cambio_contrasena' : '1';
      const activeExpression = salesColumns.has('activo') ? 'activo' : '1';
      const createdAtExpression = salesColumns.has('fecha_creacion') ? 'fecha_creacion' : 'CURRENT_TIMESTAMP';
      const legacySalesUsers = database.prepare(`SELECT nombre, correo, codigo_usuario, telefono, numero_documento, contrasena_hash, ${passwordChangeExpression} AS requiere_cambio_contrasena, ${activeExpression} AS activo, ${createdAtExpression} AS fecha_creacion FROM usuarios_ventas ORDER BY id`).all();
      const insertUser = database.prepare("INSERT INTO usuarios (correo, contrasena_hash, rol, requiere_cambio_contrasena, activo, fecha_creacion) VALUES (?, ?, 'ventas', ?, ?, ?)");
      const insertProfile = database.prepare('INSERT INTO perfiles_ventas (id_usuario, nombre, codigo_usuario, telefono, numero_documento, fecha_creacion) VALUES (?, ?, ?, ?, ?, ?)');
      for (const legacyUser of legacySalesUsers) {
        if (database.prepare('SELECT id FROM usuarios WHERE correo = ?').get(legacyUser.correo)) throw new Error(`No se puede migrar el correo duplicado ${legacyUser.correo}.`);
        const userId = Number(insertUser.run(legacyUser.correo, legacyUser.contrasena_hash, legacyUser.requiere_cambio_contrasena, legacyUser.activo, legacyUser.fecha_creacion).lastInsertRowid);
        insertProfile.run(userId, legacyUser.nombre, legacyUser.codigo_usuario, legacyUser.telefono, legacyUser.numero_documento, legacyUser.fecha_creacion);
      }
      database.exec('DROP TABLE usuarios_ventas;');
    }

    database.exec('DROP INDEX IF EXISTS indice_usuarios_cliente;');
    database.exec('COMMIT;');
  } catch (error) {
    database.exec('ROLLBACK;');
    throw error;
  } finally {
    database.exec('PRAGMA foreign_keys = ON;');
  }

  const foreignKeyProblems = database.prepare('PRAGMA foreign_key_check').all();
  if (foreignKeyProblems.length) throw new Error('La migración de usuarios dejó relaciones inválidas. Restaura el respaldo previo.');
}

migrateNormalizedUsers();
database.exec(schemaSql);
const existingProductColumns = tableColumns('productos');
if (!existingProductColumns.has('estado')) {
  database.exec("ALTER TABLE productos ADD COLUMN estado TEXT NOT NULL DEFAULT 'activo' CHECK (estado IN ('activo', 'en revisión', 'inactivo'))");
  database.prepare("UPDATE productos SET estado = CASE WHEN activo = 1 THEN 'activo' ELSE 'inactivo' END").run();
}
if (!existingProductColumns.has('presente_en_erp')) {
  database.exec('ALTER TABLE productos ADD COLUMN presente_en_erp INTEGER NOT NULL DEFAULT 0 CHECK (presente_en_erp IN (0, 1))');
}
if (!existingProductColumns.has('fecha_sincronizacion_erp')) database.exec('ALTER TABLE productos ADD COLUMN fecha_sincronizacion_erp TEXT');
function migrateProductCodeToErpCode() {
  const columns = tableColumns('productos');
  if (columns.has('codigo_erp')) return;
  if (!columns.has('codigo')) throw new Error('No se puede migrar el identificador de productos: falta la columna codigo.');

  const backupPath = path.join(dataDirectory, 'mvp_catalogo.pre-erp-code-migration.db');
  if (fs.existsSync(databasePath) && !fs.existsSync(backupPath)) fs.copyFileSync(databasePath, backupPath);

  database.exec('PRAGMA foreign_keys = OFF;');
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(`
      CREATE TABLE productos_con_codigo_erp (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        codigo_erp TEXT UNIQUE,
        nombre TEXT NOT NULL,
        descripcion TEXT,
        precio_referencial NUMERIC NOT NULL DEFAULT 0 CHECK (precio_referencial >= 0),
        id_categoria INTEGER,
        id_unidad_medida INTEGER,
        imagen_url TEXT,
        activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
        estado TEXT NOT NULL DEFAULT 'activo' CHECK (estado IN ('activo', 'en revisión', 'inactivo')),
        presente_en_erp INTEGER NOT NULL DEFAULT 0 CHECK (presente_en_erp IN (0, 1)),
        fecha_sincronizacion_erp TEXT,
        fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        fecha_actualizacion TEXT,
        FOREIGN KEY (id_categoria) REFERENCES categorias_producto(id),
        FOREIGN KEY (id_unidad_medida) REFERENCES unidades_medida(id)
      );
      INSERT INTO productos_con_codigo_erp
        (id, codigo_erp, nombre, descripcion, precio_referencial, id_categoria, id_unidad_medida, imagen_url,
         activo, estado, presente_en_erp, fecha_sincronizacion_erp, fecha_creacion, fecha_actualizacion)
      SELECT id, codigo, nombre, descripcion, precio_referencial, id_categoria, id_unidad_medida, imagen_url,
        activo, estado, presente_en_erp, fecha_sincronizacion_erp, fecha_creacion, fecha_actualizacion
      FROM productos;
      DROP TABLE productos;
      ALTER TABLE productos_con_codigo_erp RENAME TO productos;
    `);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  } finally {
    database.exec('PRAGMA foreign_keys = ON;');
  }

  if (database.prepare('PRAGMA foreign_key_check').all().length) {
    throw new Error('La migración del código ERP dejó relaciones inválidas. Restaura el respaldo previo.');
  }
}
migrateProductCodeToErpCode();
function migrateErpProductsToCatalog() {
  if (!tableDefinition('productos_erp')) return;
  const backupPath = path.join(dataDirectory, 'mvp_catalogo.pre-erp-products-unification.db');
  if (fs.existsSync(databasePath) && !fs.existsSync(backupPath)) fs.copyFileSync(databasePath, backupPath);
  const legacyProducts = database.prepare(`SELECT codigo, nombre, precio_referencial, descripcion_web, id_categoria_web,
    imagen_url_web, id_producto_web, estado, presente_en_erp, fecha_sincronizacion
    FROM productos_erp ORDER BY codigo`).all();
  const findByCode = database.prepare(`SELECT id, codigo_erp, nombre, descripcion, precio_referencial,
    id_categoria, imagen_url, activo FROM productos WHERE codigo_erp = ?`);
  const findById = database.prepare(`SELECT id, codigo_erp, nombre, descripcion, precio_referencial,
    id_categoria, imagen_url, activo FROM productos WHERE id = ?`);
  const insertProduct = database.prepare(`INSERT INTO productos
    (codigo_erp, nombre, descripcion, precio_referencial, id_categoria, imagen_url, activo, estado, presente_en_erp, fecha_sincronizacion_erp)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`);
  const updateProduct = database.prepare(`UPDATE productos SET codigo_erp = ?, nombre = ?, descripcion = ?,
    precio_referencial = ?, id_categoria = ?, imagen_url = ?, estado = ?, presente_en_erp = ?,
    fecha_sincronizacion_erp = ? WHERE id = ?`);

  database.exec('BEGIN IMMEDIATE');
  try {
    for (const legacyProduct of legacyProducts) {
      const byId = legacyProduct.id_producto_web ? findById.get(legacyProduct.id_producto_web) : null;
      const byCode = findByCode.get(legacyProduct.codigo);
      if (byId && byCode && byId.id !== byCode.id) {
        throw new Error(`No se puede unificar el producto ERP ${legacyProduct.codigo}: su vínculo apunta a otro producto web.`);
      }
      const existing = byId || byCode;
      const codeConflict = existing && findByCode.get(legacyProduct.codigo);
      if (codeConflict && codeConflict.id !== existing.id) {
        throw new Error(`No se puede unificar el producto ERP ${legacyProduct.codigo}: el código ya pertenece a otro producto web.`);
      }

      if (existing) {
        const status = existing.activo
          ? 'activo'
          : legacyProduct.estado === 'pendiente' && legacyProduct.presente_en_erp
            ? 'en revisión'
            : 'inactivo';
        updateProduct.run(
          legacyProduct.codigo,
          legacyProduct.nombre,
          existing.descripcion || legacyProduct.descripcion_web || null,
          legacyProduct.precio_referencial ?? existing.precio_referencial,
          existing.id_categoria ?? legacyProduct.id_categoria_web,
          existing.imagen_url || legacyProduct.imagen_url_web || null,
          status,
          legacyProduct.presente_en_erp,
          legacyProduct.fecha_sincronizacion,
          existing.id,
        );
      } else {
        insertProduct.run(
          legacyProduct.codigo,
          legacyProduct.nombre,
          legacyProduct.descripcion_web || null,
          legacyProduct.precio_referencial ?? 0,
          legacyProduct.id_categoria_web,
          legacyProduct.imagen_url_web,
          legacyProduct.presente_en_erp ? 'en revisión' : 'inactivo',
          legacyProduct.presente_en_erp,
          legacyProduct.fecha_sincronizacion,
        );
      }
    }
    database.exec('DROP TABLE productos_erp');
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
migrateErpProductsToCatalog();
if (!tableColumns('sincronizacion_productos_erp').has('completo')) database.exec('ALTER TABLE sincronizacion_productos_erp ADD COLUMN completo INTEGER NOT NULL DEFAULT 1 CHECK (completo IN (0, 1))');
if (!tableColumns('registro_auditoria_administrativa').has('nombre_entidad')) database.exec("ALTER TABLE registro_auditoria_administrativa ADD COLUMN nombre_entidad TEXT NOT NULL DEFAULT ''");

function getAuditEntityName(entity, entityId) {
  const nameQueries = {
    cliente: 'SELECT nombre_contacto AS name FROM clientes WHERE id = ?',
    usuario_ventas: 'SELECT nombre AS name FROM perfiles_ventas WHERE id_usuario = ?',
    producto: 'SELECT nombre AS name FROM productos WHERE id = ?',
    categoria: 'SELECT nombre AS name FROM categorias_producto WHERE id = ?',
  };
  const query = nameQueries[entity];
  if (!query) throw new Error('No se pudo identificar el tipo de registro auditado.');
  return database.prepare(query).get(Number(entityId))?.name || `${entity} #${entityId}`;
}
function recordAuditEvent(actor, entity, entityId, action, fields = []) {
  if (!actor) return;
  if (!Number.isInteger(Number(actor.id)) || !actor.email || !actor.role) throw new Error('No se pudo identificar al responsable del cambio.');
  const entityName = getAuditEntityName(entity, entityId);
  database.prepare('INSERT INTO registro_auditoria_administrativa (entidad, id_entidad, nombre_entidad, accion, id_actor, correo_actor, rol_actor, campos_modificados) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(entity, Number(entityId), entityName, action, Number(actor.id), actor.email, actor.role, JSON.stringify([...new Set(fields)]));
}
function listAuditEvents(limit = 200) {
  const maximum = Math.min(500, Math.max(1, Number(limit) || 200));
  return database.prepare('SELECT id, entidad AS entity, id_entidad AS entityId, nombre_entidad AS entityName, accion AS action, id_actor AS actorId, correo_actor AS actorEmail, rol_actor AS actorRole, campos_modificados AS changedFields, fecha AS createdAt FROM registro_auditoria_administrativa ORDER BY id DESC LIMIT ?').all(maximum).map((event) => ({ ...event, entityName: event.entityName || getAuditEntityName(event.entity, event.entityId), changedFields: JSON.parse(event.changedFields) }));
}

// Mantiene el correo de acceso del cliente sincronizado con su ficha comercial.
function synchronizeClientAccountEmails() {
  const mismatches = database.prepare("SELECT u.id AS userId, c.correo AS clientEmail FROM usuarios u JOIN clientes c ON c.id = u.id_cliente WHERE u.rol = 'cliente' AND u.correo <> c.correo").all();
  const findConflict = database.prepare('SELECT id FROM usuarios WHERE lower(correo) = lower(?) AND id <> ?');
  const updateEmail = database.prepare('UPDATE usuarios SET correo = ? WHERE id = ?');
  for (const account of mismatches) {
    if (findConflict.get(account.clientEmail, account.userId)) throw new Error(`No se puede sincronizar el correo del cliente ${account.clientEmail} porque ya pertenece a otra cuenta.`);
    updateEmail.run(account.clientEmail, account.userId);
  }
}

synchronizeClientAccountEmails();
// Mantiene compatible la base de datos que ya se creó antes de estos campos.
['departamento', 'provincia', 'distrito'].forEach((column) => {
  try { database.exec(`ALTER TABLE clientes ADD COLUMN ${column} TEXT`); } catch { /* La columna ya existe. */ }
});
try { database.exec('ALTER TABLE usuarios ADD COLUMN requiere_cambio_contrasena INTEGER NOT NULL DEFAULT 0'); } catch { /* La columna ya existe. */ }
try { database.exec('ALTER TABLE configuracion_empresa ADD COLUMN clientes_historicos INTEGER NOT NULL DEFAULT 0'); } catch { /* La columna ya existe. */ }
['facebook_url', 'instagram_url', 'linkedin_url'].forEach((column) => { try { database.exec(`ALTER TABLE configuracion_empresa ADD COLUMN ${column} TEXT`); } catch { /* La columna ya existe. */ } });
try { database.exec('ALTER TABLE configuracion_empresa ADD COLUMN telefono_contacto TEXT'); } catch { /* La columna ya existe. */ }
try { database.exec('ALTER TABLE configuracion_empresa ADD COLUMN correo_contacto TEXT'); } catch { /* La columna ya existe. */ }
try { database.exec('ALTER TABLE configuracion_empresa ADD COLUMN firma_correo TEXT'); } catch { /* La columna ya existe. */ }
['kpi_experiencia_valor TEXT', 'kpi_experiencia_descripcion TEXT', 'kpi_productos_valor TEXT', 'kpi_productos_descripcion TEXT', 'kpi_clientes_valor TEXT', 'kpi_clientes_descripcion TEXT'].forEach((definition) => { try { database.exec(`ALTER TABLE configuracion_empresa ADD COLUMN ${definition}`); } catch { /* La columna ya existe. */ } });
['sobre_nosotros_descripcion TEXT', 'sobre_nosotros_imagen TEXT'].forEach((definition) => { try { database.exec(`ALTER TABLE configuracion_empresa ADD COLUMN ${definition}`); } catch { /* La columna ya existe. */ } });
['proposito TEXT', 'mision TEXT', 'vision TEXT'].forEach((definition) => { try { database.exec(`ALTER TABLE configuracion_empresa ADD COLUMN ${definition}`); } catch { /* La columna ya existe. */ } });
try { database.exec('ALTER TABLE configuracion_empresa ADD COLUMN imagen_popup_publicitario TEXT'); } catch { /* La columna ya existe. */ }
['id_categoria_padre INTEGER', 'imagen_url TEXT'].forEach((definition) => { try { database.exec(`ALTER TABLE categorias_producto ADD COLUMN ${definition}`); } catch { /* La columna ya existe. */ } });
['latitud', 'longitud'].forEach((column) => { try { database.exec(`ALTER TABLE puntos_atencion ADD COLUMN ${column} REAL`); } catch { /* La columna ya existe. */ } });
try { database.exec('ALTER TABLE puntos_atencion ADD COLUMN horario_atencion TEXT'); } catch { /* La columna ya existe. */ }
try { database.exec("ALTER TABLE postulaciones_laborales ADD COLUMN tipo_documento TEXT NOT NULL DEFAULT 'DNI'"); } catch { /* La columna ya existe o aún se crea con el esquema actual. */ }
database.prepare("UPDATE puntos_atencion SET horario_atencion = '7am a 6pm' WHERE horario_atencion IS NULL OR TRIM(horario_atencion) = ''").run();

const mediaTypes = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
// Comprueba los datos de imagen recibidos antes de guardarlos.
function parseDataImage(value) { const match = String(value || '').match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/); return match ? { mime: match[1], content: Buffer.from(match[2], 'base64') } : null; }
function mediaReference(value) { return String(value || '').replace(/^\/+/, ''); }
function isMediaReference(value) { return /^media\/(?:banners|partners|categories|products|timeline|about|popups)\/[a-f0-9-]+\.(?:png|jpg|webp)$/.test(mediaReference(value)); }
function publicImageUrl(value) { return isMediaReference(value) ? `/${mediaReference(value)}` : value; }
function mediaFile(value) { const reference = String(value || '').replace(/^\//, ''); if (!isMediaReference(reference)) return null; const relativePath = reference.slice('media/'.length); const filePath = path.join(mediaRoot, relativePath); if (!fs.existsSync(filePath)) return null; const extension = path.extname(filePath).toLowerCase(); return { path: filePath, mime: extension === '.png' ? 'image/png' : extension === '.webp' ? 'image/webp' : 'image/jpeg' }; }
// Guarda una imagen y devuelve la referencia para recuperarla.
function saveMediaImage(value, group) { const dataImage = parseDataImage(value); if (!dataImage) return isMediaReference(value) ? mediaReference(value) : value || null; const extension = mediaTypes[dataImage.mime]; const directory = path.join(mediaRoot, group); fs.mkdirSync(directory, { recursive: true }); const reference = `media/${group}/${crypto.randomUUID()}.${extension}`; fs.writeFileSync(path.join(mediaRoot, reference.slice('media/'.length)), dataImage.content); return reference; }
function deleteMediaImage(value) { const file = mediaFile(value); if (file) fs.rmSync(file.path, { force: true }); }
// Sustituye una imagen y elimina el archivo anterior cuando corresponde.
function replaceMediaImage(currentValue, nextValue, group) { const stored = saveMediaImage(nextValue, group); if (stored !== currentValue) deleteMediaImage(currentValue); return stored; }
// Traslada las imágenes antiguas al almacenamiento de archivos.
function migrateLegacyImages() { const targets = [['banners_publicitarios', 'imagen_url', 'banners'], ['socios_comerciales', 'imagen_url', 'partners'], ['categorias_producto', 'imagen_url', 'categories'], ['productos', 'imagen_url', 'products'], ['hitos_historia', 'imagen_url', 'timeline'], ['configuracion_empresa', 'sobre_nosotros_imagen', 'about'], ['configuracion_empresa', 'imagen_popup_publicitario', 'popups']]; const pending = targets.map(([table, column, group]) => ({ table, column, group, rows: database.prepare(`SELECT id, ${column} AS image FROM ${table} WHERE ${column} LIKE 'data:image/%'`).all() })).filter((target) => target.rows.length); if (!pending.length) return; const backupPath = path.join(dataDirectory, 'mvp_catalogo.pre-media-migration.db'); if (!fs.existsSync(backupPath)) fs.copyFileSync(databasePath, backupPath); pending.forEach(({ table, column, group, rows }) => { const update = database.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`); rows.forEach((row) => update.run(saveMediaImage(row.image, group), row.id)); }); database.exec('VACUUM'); }

// Genera el siguiente código visible para cotizaciones o pedidos.
function nextCode(prefix, table, digits = 4) {
  const rows = database.prepare(`SELECT codigo FROM ${table}`).all().filter((row) => String(row.codigo).startsWith(`${prefix}-`));
  const highest = rows.reduce((max, row) => Math.max(max, Number(String(row.codigo).split('-')[1]) || 0), 0);
  return `${prefix}-${String(highest + 1).padStart(digits, '0')}`;
}

function getOrCreateCategory(name) {
  const current = database.prepare('SELECT id FROM categorias_producto WHERE nombre = ? AND activo = 1').get(name);
  if (current) return current.id;
  return Number(database.prepare('INSERT INTO categorias_producto (nombre) VALUES (?)').run(name).lastInsertRowid);
}

function getDefaultUnit() {
  const current = database.prepare("SELECT id, activo FROM unidades_medida WHERE abreviatura = 'sac'").get();
  if (current) { if (!current.activo) database.prepare('UPDATE unidades_medida SET activo = 1 WHERE id = ?').run(current.id); return current.id; }
  return Number(database.prepare("INSERT INTO unidades_medida (nombre, abreviatura) VALUES ('Sacos', 'sac')").run().lastInsertRowid);
}
function configureOrderUnits() {
  const units = [['Sacos', 'sac'], ['Cajas', 'caj'], ['Paquetes', 'paq']];
  units.forEach(([name, abbreviation]) => {
    const current = database.prepare('SELECT id FROM unidades_medida WHERE abreviatura = ?').get(abbreviation);
    if (!current) database.prepare('INSERT INTO unidades_medida (nombre, abreviatura) VALUES (?, ?)').run(name, abbreviation);
  });
}
function listUnits() { return database.prepare('SELECT id, nombre AS name, abreviatura AS abbreviation FROM unidades_medida WHERE activo = 1 ORDER BY nombre').all(); }
function getUnitByAbbreviation(abbreviation) { const unit = database.prepare('SELECT id FROM unidades_medida WHERE abreviatura = ? AND activo = 1').get(abbreviation); if (!unit) throw new Error('Selecciona una unidad de medida válida.'); return unit.id; }
// Registra una unidad nueva o recupera una unidad eliminada con los mismos datos.
function createUnit(data) { const name = String(data.name || '').trim(), abbreviation = String(data.abbreviation || '').trim().toLowerCase(); const existing = database.prepare('SELECT id, nombre, abreviatura, activo FROM unidades_medida WHERE nombre = ? COLLATE NOCASE OR abreviatura = ? COLLATE NOCASE').get(name, abbreviation); if (existing) { if (!existing.activo && existing.nombre.toLowerCase() === name.toLowerCase() && existing.abreviatura.toLowerCase() === abbreviation) { database.prepare('UPDATE unidades_medida SET nombre = ?, abreviatura = ?, activo = 1 WHERE id = ?').run(name, abbreviation, existing.id); return listUnits().find((unit) => unit.id === existing.id); } throw new Error(existing.nombre.toLowerCase() === name.toLowerCase() ? 'Ya existe una unidad con ese nombre.' : 'Ya existe una unidad con esa abreviatura.'); } const id = Number(database.prepare('INSERT INTO unidades_medida (nombre, abreviatura) VALUES (?, ?)').run(name, abbreviation).lastInsertRowid); return listUnits().find((unit) => unit.id === id); }
// Actualiza el nombre y la abreviatura de una unidad activa.
function updateUnit(id, data) { const current = database.prepare('SELECT id FROM unidades_medida WHERE id = ? AND activo = 1').get(id); if (!current) return null; const name = String(data.name || '').trim(), abbreviation = String(data.abbreviation || '').trim().toLowerCase(); const duplicate = database.prepare('SELECT nombre, abreviatura FROM unidades_medida WHERE id <> ? AND (nombre = ? COLLATE NOCASE OR abreviatura = ? COLLATE NOCASE)').get(id, name, abbreviation); if (duplicate) throw new Error(duplicate.nombre.toLowerCase() === name.toLowerCase() ? 'Ya existe una unidad con ese nombre.' : 'Ya existe una unidad con esa abreviatura.'); database.prepare('UPDATE unidades_medida SET nombre = ?, abreviatura = ? WHERE id = ?').run(name, abbreviation, id); return listUnits().find((unit) => unit.id === Number(id)); }
// Retira una unidad de las listas cuando ningún producto activo la utiliza.
function deleteUnit(id) { if (database.prepare('SELECT id FROM productos WHERE id_unidad_medida = ? AND activo = 1 LIMIT 1').get(id)) throw new Error('No puedes eliminar una unidad que tiene productos asociados. Cambia primero la unidad de esos productos.'); return database.prepare('UPDATE unidades_medida SET activo = 0 WHERE id = ? AND activo = 1').run(id).changes > 0; }
const defaultAboutDescription = 'Nuestra propuesta de valor se basa en combinar experiencia, cobertura comercial, capacidad logística y conocimiento de los mercados locales, ofreciendo un portafolio diversificado de productos de consumo masivo y atención cercana a nuestros clientes. La presencia a nivel nacional, junto con nuestra capacidad de distribución terrestre y fluvial, nos permite atender mercados de difícil acceso y generar oportunidades de crecimiento sostenible.';
const defaultPurpose = 'Impulsar el crecimiento de nuestros clientes con productos confiables, atención cercana y soluciones que generen valor.';
const defaultMission = 'Ofrecer productos y asesoría de calidad, respondiendo con agilidad a las necesidades de cada cliente.';
const defaultVision = 'Ser una empresa referente en nuestro sector, reconocida por innovación, confianza y relaciones duraderas.';
// Recupera la configuración de contacto y contenido de la empresa.
function getCompanySettings() { return database.prepare('SELECT numero_whatsapp AS whatsappNumber, telefono_contacto AS contactPhone, correo_contacto AS contactEmail, facebook_url AS facebookUrl, instagram_url AS instagramUrl, linkedin_url AS linkedinUrl, firma_correo AS emailSignature, kpi_experiencia_valor AS experienceValue, kpi_experiencia_descripcion AS experienceDescription, kpi_productos_valor AS productsValue, kpi_productos_descripcion AS productsDescription, kpi_clientes_valor AS clientsValue, kpi_clientes_descripcion AS clientsDescription FROM configuracion_empresa WHERE id = 1').get() || { whatsappNumber: '', contactPhone: '', contactEmail: '', facebookUrl: '', instagramUrl: '', linkedinUrl: '', emailSignature: '', experienceValue: '', experienceDescription: '', productsValue: '', productsDescription: '', clientsValue: '', clientsDescription: '' }; }
function getAboutSettings() { const settings = database.prepare('SELECT sobre_nosotros_descripcion AS description, sobre_nosotros_imagen AS image, proposito AS purpose, mision AS mission, vision FROM configuracion_empresa WHERE id = 1').get() || {}; return { description: settings.description || defaultAboutDescription, purpose: settings.purpose || defaultPurpose, mission: settings.mission || defaultMission, vision: settings.vision || defaultVision, hasImage: Boolean(settings.image) }; }
function getAboutSettingsAdmin() { const settings = database.prepare('SELECT sobre_nosotros_descripcion AS description, sobre_nosotros_imagen AS image, proposito AS purpose, mision AS mission, vision FROM configuracion_empresa WHERE id = 1').get() || {}; return { description: settings.description || defaultAboutDescription, purpose: settings.purpose || defaultPurpose, mission: settings.mission || defaultMission, vision: settings.vision || defaultVision, image: publicImageUrl(settings.image || '') }; }
function getAboutImage() { return database.prepare('SELECT sobre_nosotros_imagen AS image FROM configuracion_empresa WHERE id = 1').get()?.image || ''; }
// Guarda la descripción y la imagen de Sobre nosotros.
function updateAboutSettings(data) { const current = getAboutImage(); const image = replaceMediaImage(current, data.image, 'about'); database.prepare('INSERT INTO configuracion_empresa (id, sobre_nosotros_descripcion, sobre_nosotros_imagen, proposito, mision, vision, fecha_actualizacion) VALUES (1, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET sobre_nosotros_descripcion = excluded.sobre_nosotros_descripcion, sobre_nosotros_imagen = excluded.sobre_nosotros_imagen, proposito = excluded.proposito, mision = excluded.mision, vision = excluded.vision, fecha_actualizacion = CURRENT_TIMESTAMP').run(data.description.trim(), image || null, data.purpose.trim(), data.mission.trim(), data.vision.trim()); return getAboutSettingsAdmin(); }
function getPromotionalPopup() { return { hasImage: Boolean(database.prepare('SELECT imagen_popup_publicitario AS image FROM configuracion_empresa WHERE id = 1').get()?.image) }; }
function getPromotionalPopupAdmin() { const image = database.prepare('SELECT imagen_popup_publicitario AS image FROM configuracion_empresa WHERE id = 1').get()?.image || ''; return { image: publicImageUrl(image) }; }
function getPromotionalPopupImage() { return database.prepare('SELECT imagen_popup_publicitario AS image FROM configuracion_empresa WHERE id = 1').get()?.image || ''; }
// Guarda la imagen de publicidad emergente.
function updatePromotionalPopup(imageValue) { const current = getPromotionalPopupImage(); const image = replaceMediaImage(current, imageValue, 'popups'); database.prepare('INSERT INTO configuracion_empresa (id, imagen_popup_publicitario, fecha_actualizacion) VALUES (1, ?, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET imagen_popup_publicitario = excluded.imagen_popup_publicitario, fecha_actualizacion = CURRENT_TIMESTAMP').run(image || null); return getPromotionalPopupAdmin(); }
function deletePromotionalPopup() { const current = getPromotionalPopupImage(); if (!current) return false; deleteMediaImage(current); database.prepare('UPDATE configuracion_empresa SET imagen_popup_publicitario = NULL, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = 1').run(); return true; }
function updateContactNumbers(whatsAppNumber, contactPhone, contactEmail) { database.prepare("INSERT INTO configuracion_empresa (id, numero_whatsapp, telefono_contacto, correo_contacto, fecha_actualizacion) VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET numero_whatsapp = excluded.numero_whatsapp, telefono_contacto = excluded.telefono_contacto, correo_contacto = excluded.correo_contacto, fecha_actualizacion = CURRENT_TIMESTAMP").run(whatsAppNumber || null, contactPhone || null, contactEmail || null); return getCompanySettings(); }
function updateSocialNetworks(networks) { database.prepare("INSERT INTO configuracion_empresa (id, facebook_url, instagram_url, linkedin_url, fecha_actualizacion) VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET facebook_url = excluded.facebook_url, instagram_url = excluded.instagram_url, linkedin_url = excluded.linkedin_url, fecha_actualizacion = CURRENT_TIMESTAMP").run(networks.facebookUrl || null, networks.instagramUrl || null, networks.linkedinUrl || null); return getCompanySettings(); }
function updateExperienceKpis(data) { database.prepare('INSERT INTO configuracion_empresa (id, kpi_experiencia_valor, kpi_experiencia_descripcion, kpi_productos_valor, kpi_productos_descripcion, kpi_clientes_valor, kpi_clientes_descripcion, fecha_actualizacion) VALUES (1, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET kpi_experiencia_valor = excluded.kpi_experiencia_valor, kpi_experiencia_descripcion = excluded.kpi_experiencia_descripcion, kpi_productos_valor = excluded.kpi_productos_valor, kpi_productos_descripcion = excluded.kpi_productos_descripcion, kpi_clientes_valor = excluded.kpi_clientes_valor, kpi_clientes_descripcion = excluded.kpi_clientes_descripcion, fecha_actualizacion = CURRENT_TIMESTAMP').run(data.experienceValue.trim(), data.experienceDescription.trim(), data.productsValue.trim(), data.productsDescription.trim(), data.clientsValue.trim(), data.clientsDescription.trim()); return getCompanySettings(); }
// Guarda la firma común de las plantillas de correo.
function updateEmailSignature(signature) { database.prepare("INSERT INTO configuracion_empresa (id, firma_correo, fecha_actualizacion) VALUES (1, ?, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET firma_correo = excluded.firma_correo, fecha_actualizacion = CURRENT_TIMESTAMP").run(signature || null); return getCompanySettings().emailSignature || ''; }
const emailTemplateDefaults = {
  quote_sales: { subject: '[{{quote_code}}] Nueva Solicitud de Pedido recibida', body: 'Nueva Solicitud de Pedido {{quote_code}}\n\nCliente: {{customer_name}}\nCorreo: {{customer_email}}\nTeléfono: {{customer_phone}}\nProducto: {{product}}\nMensaje: {{message}}\n\nIngresa al panel de administración para atenderla.\n\n{{company_signature}}' },
  quote_customer: { subject: 'Recibimos tu Solicitud de Pedido {{quote_code}}', body: 'Hola, {{customer_name}}.\n\nRecibimos tu Solicitud de Pedido {{quote_code}} para {{product}}.\nEl equipo comercial se comunicará contigo pronto.\n\n{{company_signature}}' },
  order_created: { subject: 'Pedido {{order_code}} confirmado', body: 'Hola, {{customer_name}}.\n\nTu pedido {{order_code}} fue creado.\nProducto: {{product}}\nCantidad: {{quantity}} {{unit}}\nFecha estimada de entrega: {{estimated_delivery_date}}\n\nPuedes revisar el seguimiento desde tu cuenta.\n\n{{company_signature}}' },
  order_in_transit: { subject: 'Tu pedido {{order_code}} está en camino', body: 'Hola, {{customer_name}}.\n\nEl pedido {{order_code}} ya se encuentra en camino.\nFecha estimada de entrega: {{estimated_delivery_date}}\n\nPuedes revisar el seguimiento desde tu cuenta.\n\n{{company_signature}}' },
};
// Crea las plantillas de correo que falten.
function initializeEmailTemplates() {
  const insert = database.prepare('INSERT OR IGNORE INTO plantillas_correo (tipo, asunto, cuerpo) VALUES (?, ?, ?)');
  const migrate = database.prepare('UPDATE plantillas_correo SET asunto = ?, cuerpo = ?, fecha_actualizacion = CURRENT_TIMESTAMP WHERE tipo = ? AND asunto = ? AND cuerpo = ?');
  const previousDefaults = {
    quote_sales: {
      subject: emailTemplateDefaults.quote_sales.subject.replace('Nueva Solicitud de Pedido', 'Nueva cotizaci\u00f3n'),
      body: emailTemplateDefaults.quote_sales.body.replace('Nueva Solicitud de Pedido', 'Nueva cotizaci\u00f3n')
    },
    quote_customer: {
      subject: emailTemplateDefaults.quote_customer.subject.replace('Solicitud de Pedido', 'cotizaci\u00f3n'),
      body: emailTemplateDefaults.quote_customer.body.replace('Solicitud de Pedido', 'solicitud de cotizaci\u00f3n')
    }
  };
  Object.entries(emailTemplateDefaults).forEach(([type, template]) => {
    insert.run(type, template.subject, template.body);
    const previous = previousDefaults[type];
    if (previous) migrate.run(template.subject, template.body, type, previous.subject, previous.body);
  });
}
function listEmailTemplates() { return database.prepare('SELECT tipo AS type, asunto AS subject, cuerpo AS body FROM plantillas_correo ORDER BY tipo').all(); }
function getEmailTemplate(type) { return database.prepare('SELECT tipo AS type, asunto AS subject, cuerpo AS body FROM plantillas_correo WHERE tipo = ?').get(type) || null; }
function updateEmailTemplate(type, data) { database.prepare("INSERT INTO plantillas_correo (tipo, asunto, cuerpo, fecha_actualizacion) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ON CONFLICT(tipo) DO UPDATE SET asunto = excluded.asunto, cuerpo = excluded.cuerpo, fecha_actualizacion = CURRENT_TIMESTAMP").run(type, data.subject, data.body); return getEmailTemplate(type); }
// Consulta los indicadores adicionales de la página principal.
function listAdditionalKpis() { return database.prepare('SELECT id, titulo AS title, valor AS value, descripcion AS description FROM kpis_adicionales WHERE activo = 1 ORDER BY id').all(); }
function createAdditionalKpi(data) { const id = Number(database.prepare('INSERT INTO kpis_adicionales (titulo, valor, descripcion) VALUES (?, ?, ?)').run(data.title, data.value, data.description || null).lastInsertRowid); return listAdditionalKpis().find((item) => item.id === id); }
function deleteAdditionalKpi(id) { return database.prepare('UPDATE kpis_adicionales SET activo = 0 WHERE id = ?').run(id).changes > 0; }
function getKpis() { const settings = getCompanySettings(); return [{ title: 'Años de experiencia', value: settings.experienceValue || '+21', description: settings.experienceDescription || 'Desde 2005' }, { title: 'Productos disponibles', value: settings.productsValue || '+4', description: settings.productsDescription || 'En nuestro catálogo' }, { title: 'Clientes atendidos', value: settings.clientsValue || '+3', description: settings.clientsDescription || 'Históricos y actuales' }, ...listAdditionalKpis()]; }
// Consulta los hitos que forman la historia de la empresa.
function listTimelineItems() { return database.prepare('SELECT id, anio AS year, titulo AS title, descripcion AS text, imagen_url AS image FROM hitos_historia WHERE activo = 1 ORDER BY anio').all().map((item) => ({ ...item, image: publicImageUrl(item.image) })); }
function createTimelineItem(data) { const image = saveMediaImage(data.image, 'timeline'); const id = Number(database.prepare('INSERT INTO hitos_historia (anio, titulo, descripcion, imagen_url) VALUES (?, ?, ?, ?)').run(Number(data.year), data.title, data.text, image || null).lastInsertRowid); return listTimelineItems().find((item) => item.id === id); }
function updateTimelineItem(id, data) { const current = database.prepare('SELECT imagen_url AS image FROM hitos_historia WHERE id = ? AND activo = 1').get(id); if (!current) return null; const image = replaceMediaImage(current.image, data.image, 'timeline'); const result = database.prepare('UPDATE hitos_historia SET anio = ?, titulo = ?, descripcion = ?, imagen_url = ? WHERE id = ? AND activo = 1').run(Number(data.year), data.title, data.text, image || null, id); return result.changes ? listTimelineItems().find((item) => item.id === id) : null; }
function deleteTimelineItem(id) { const current = database.prepare('SELECT imagen_url AS image FROM hitos_historia WHERE id = ? AND activo = 1').get(id); const result = database.prepare('UPDATE hitos_historia SET activo = 0 WHERE id = ?').run(id); if (result.changes) deleteMediaImage(current?.image); return result.changes > 0; }
// Conserva el contenido legal como texto y mantiene el orden en que se crean sus secciones.
function listPrivacyPolicySections() { return database.prepare('SELECT id, titulo AS title, contenido AS content FROM secciones_politica_privacidad WHERE activo = 1 ORDER BY orden, id').all(); }
function createPrivacyPolicySection(data) { const nextOrder = Number(database.prepare('SELECT COALESCE(MAX(orden), 0) + 1 AS nextOrder FROM secciones_politica_privacidad WHERE activo = 1').get().nextOrder); const id = Number(database.prepare('INSERT INTO secciones_politica_privacidad (titulo, contenido, orden) VALUES (?, ?, ?)').run(data.title, data.content, nextOrder).lastInsertRowid); return listPrivacyPolicySections().find((section) => section.id === id); }
function updatePrivacyPolicySection(id, data) { const result = database.prepare('UPDATE secciones_politica_privacidad SET titulo = ?, contenido = ?, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ? AND activo = 1').run(data.title, data.content, id); return result.changes ? listPrivacyPolicySections().find((section) => section.id === Number(id)) : null; }
function deletePrivacyPolicySection(id) { return database.prepare('UPDATE secciones_politica_privacidad SET activo = 0, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ? AND activo = 1').run(id).changes > 0; }
// Consulta las imágenes del carrusel publicitario.
function listBanners() { return database.prepare("SELECT id FROM banners_publicitarios WHERE activo = 1 AND imagen_url IS NOT NULL AND imagen_url <> '' ORDER BY id").all(); }
function getBannerImage(bannerId) { return database.prepare("SELECT imagen_url AS image FROM banners_publicitarios WHERE id = ? AND activo = 1 AND imagen_url IS NOT NULL AND imagen_url <> ''").get(Number(bannerId))?.image || null; }
function listBannersAdmin() { return database.prepare("SELECT id, imagen_url AS image FROM banners_publicitarios WHERE activo = 1 ORDER BY id").all().map((item) => ({ ...item, image: publicImageUrl(item.image) })); }
function createBanner(data) { const id = Number(database.prepare('INSERT INTO banners_publicitarios (titulo, imagen_url) VALUES (?, ?)').run('Banner', saveMediaImage(data.image, 'banners'))); return listBannersAdmin().find((item) => item.id === id); }
function updateBanner(id, data) { const current = database.prepare('SELECT imagen_url AS image FROM banners_publicitarios WHERE id = ? AND activo = 1').get(id); if (!current) return null; const image = replaceMediaImage(current.image, data.image, 'banners'); const result = database.prepare('UPDATE banners_publicitarios SET imagen_url = ?, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ? AND activo = 1').run(image, id); return result.changes ? listBannersAdmin().find((item) => item.id === id) : null; }
function deleteBanner(id) { const current = database.prepare('SELECT imagen_url AS image FROM banners_publicitarios WHERE id = ? AND activo = 1').get(id); const result = database.prepare('UPDATE banners_publicitarios SET activo = 0, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ?').run(id); if (result.changes) deleteMediaImage(current?.image); return result.changes > 0; }
// Consulta los socios comerciales mostrados en la web.
function listCommercialPartners() { return database.prepare('SELECT id, nombre AS name, imagen_url AS image FROM socios_comerciales WHERE activo = 1 ORDER BY id').all().map((item) => ({ ...item, image: publicImageUrl(item.image) })); }
function createCommercialPartner(data) { const id = Number(database.prepare('INSERT INTO socios_comerciales (nombre, imagen_url) VALUES (?, ?)').run(data.name, saveMediaImage(data.image, 'partners')).lastInsertRowid); return listCommercialPartners().find((item) => item.id === id); }
function updateCommercialPartner(id, data) { const current = database.prepare('SELECT imagen_url AS image FROM socios_comerciales WHERE id = ? AND activo = 1').get(id); if (!current) return null; const image = replaceMediaImage(current.image, data.image, 'partners'); const result = database.prepare('UPDATE socios_comerciales SET nombre = ?, imagen_url = ?, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ? AND activo = 1').run(data.name, image, id); return result.changes ? listCommercialPartners().find((item) => item.id === id) : null; }
function deleteCommercialPartner(id) { const current = database.prepare('SELECT imagen_url AS image FROM socios_comerciales WHERE id = ? AND activo = 1').get(id); const result = database.prepare('UPDATE socios_comerciales SET activo = 0, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ?').run(id); if (result.changes) deleteMediaImage(current?.image); return result.changes > 0; }
// Consulta los puntos de recojo y sus coordenadas.
function listAttentionPoints() { return database.prepare('SELECT id, nombre AS name, direccion AS address, horario_atencion AS schedule, latitud AS latitude, longitud AS longitude FROM puntos_atencion WHERE activo = 1 ORDER BY id').all(); }
// Valida los valores de latitud y longitud de un punto de recojo.
function coordinate(value) { if (value === null || value === undefined || value === '') return null; const number = Number(value); return Number.isFinite(number) ? number : null; }
function createAttentionPoint(data) { const id = Number(database.prepare('INSERT INTO puntos_atencion (nombre, direccion, horario_atencion, latitud, longitud) VALUES (?, ?, ?, ?, ?)').run(data.name, data.address, data.schedule || '7am a 6pm', coordinate(data.latitude), coordinate(data.longitude)).lastInsertRowid); return listAttentionPoints().find((item) => item.id === id); }
function updateAttentionPoint(id, data) { const current = database.prepare('SELECT latitud AS latitude, longitud AS longitude, horario_atencion AS schedule FROM puntos_atencion WHERE id = ? AND activo = 1').get(id); if (!current) return null; const latitude = data.latitude === undefined ? current.latitude : coordinate(data.latitude); const longitude = data.longitude === undefined ? current.longitude : coordinate(data.longitude); const schedule = data.schedule === undefined ? current.schedule : (data.schedule || '7am a 6pm'); const result = database.prepare('UPDATE puntos_atencion SET nombre = ?, direccion = ?, horario_atencion = ?, latitud = ?, longitud = ?, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ? AND activo = 1').run(data.name, data.address, schedule, latitude, longitude, id); return result.changes ? listAttentionPoints().find((item) => item.id === id) : null; }
function deleteAttentionPoint(id) { return database.prepare('UPDATE puntos_atencion SET activo = 0, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ?').run(id).changes > 0; }

function getOrCreateCustomer(name, email, phone) {
  const current = database.prepare('SELECT id FROM clientes WHERE correo = ?').get(email);
  if (current) {
    database.prepare('UPDATE clientes SET nombre_contacto = ?, telefono = COALESCE(NULLIF(?, \'\'), telefono) WHERE id = ?').run(name, phone || '', current.id);
    return current.id;
  }
  return Number(database.prepare('INSERT INTO clientes (nombre_contacto, correo, telefono) VALUES (?, ?, ?)').run(name, email, phone || null).lastInsertRowid);
}

const clientFields = 'id, nombre_contacto AS name, correo AS email, telefono AS phone, razon_social AS company, tipo_documento AS documentType, numero_documento AS documentNumber, direccion AS address, departamento AS department, provincia AS province, distrito AS district';
// Consulta los clientes registrados para el panel administrativo.
function listClients() { return database.prepare(`SELECT ${clientFields}, EXISTS (SELECT 1 FROM usuarios u WHERE u.id_cliente = clientes.id AND u.rol = 'cliente' AND u.activo = 1) AS hasAccount FROM clientes WHERE activo = 1 ORDER BY id DESC`).all().map((client) => ({ ...client, hasAccount: Boolean(client.hasAccount) })); }
function listInactiveClients() { return database.prepare(`SELECT ${clientFields}, EXISTS (SELECT 1 FROM usuarios u WHERE u.id_cliente = clientes.id AND u.rol = 'cliente') AS hasAccount FROM clientes WHERE activo = 0 ORDER BY id DESC`).all().map((client) => ({ ...client, hasAccount: Boolean(client.hasAccount) })); }
function createClient(data, actor) {
  database.exec('BEGIN');
  try {
    const existing = database.prepare('SELECT id, activo FROM clientes WHERE lower(correo) = lower(?)').get(data.email);
    if (existing?.activo) throw new Error('Ese correo ya pertenece a un cliente activo.');
    const account = existing && database.prepare("SELECT id FROM usuarios WHERE id_cliente = ? AND rol = 'cliente'").get(existing.id);
    if (database.prepare('SELECT id FROM usuarios WHERE lower(correo) = lower(?) AND id <> ?').get(data.email, account?.id ?? -1)) throw new Error('Ese correo ya pertenece a otra cuenta.');
    let id;
    if (existing) {
      id = existing.id;
      database.prepare('UPDATE clientes SET nombre_contacto = ?, correo = ?, telefono = ?, razon_social = ?, tipo_documento = ?, numero_documento = ?, direccion = ?, departamento = ?, provincia = ?, distrito = ?, activo = 1 WHERE id = ?').run(data.name, data.email, data.phone || null, data.company || null, data.documentType || null, data.documentNumber || null, data.address || null, data.department || null, data.province || null, data.district || null, id);
      if (account) database.prepare('UPDATE usuarios SET correo = ?, contrasena_hash = ?, requiere_cambio_contrasena = 1, activo = 1 WHERE id = ?').run(data.email, hashPassword(data.temporaryPassword), account.id);
      else database.prepare("INSERT INTO usuarios (id_cliente, correo, contrasena_hash, rol, requiere_cambio_contrasena) VALUES (?, ?, ?, 'cliente', 1)").run(id, data.email, hashPassword(data.temporaryPassword));
    } else {
      id = Number(database.prepare('INSERT INTO clientes (nombre_contacto, correo, telefono, razon_social, tipo_documento, numero_documento, direccion, departamento, provincia, distrito) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(data.name, data.email, data.phone || null, data.company || null, data.documentType || null, data.documentNumber || null, data.address || null, data.department || null, data.province || null, data.district || null).lastInsertRowid);
      database.prepare("INSERT INTO usuarios (id_cliente, correo, contrasena_hash, rol, requiere_cambio_contrasena) VALUES (?, ?, ?, 'cliente', 1)").run(id, data.email, hashPassword(data.temporaryPassword));
    }
    recordAuditEvent(actor, 'cliente', id, existing ? 'reactivado' : 'creado', ['name', 'email', 'phone', 'company', 'documentType', 'documentNumber', 'address', 'department', 'province', 'district', ...(existing ? ['active'] : []), 'temporaryPasswordSet']);
    database.exec('COMMIT');
    const client = listClients().find((item) => item.id === id);
    return existing ? { ...client, reactivated: true } : client;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function updateClient(id, data, actor) {
  const client = database.prepare('SELECT id, nombre_contacto AS name, correo AS email, telefono AS phone, razon_social AS company, tipo_documento AS documentType, numero_documento AS documentNumber, direccion AS address, departamento AS department, provincia AS province, distrito AS district FROM clientes WHERE id = ? AND activo = 1').get(id);
  if (!client) return null;
  const account = database.prepare("SELECT id FROM usuarios WHERE id_cliente = ? AND rol = 'cliente'").get(id);
  if (database.prepare('SELECT id FROM usuarios WHERE lower(correo) = lower(?) AND id <> ?').get(data.email, account?.id ?? -1)) throw new Error('Ese correo ya pertenece a otra cuenta.');
  const passwordReset = typeof data.temporaryPassword === 'string' && data.temporaryPassword.length > 0;
  const next = { name: data.name, email: data.email, phone: data.phone || null, company: data.company || null, documentType: data.documentType || null, documentNumber: data.documentNumber || null, address: data.address || null, department: data.department || null, province: data.province || null, district: data.district || null };
  const changedFields = Object.keys(next).filter((field) => String(client[field] ?? '') !== String(next[field] ?? ''));
  if (passwordReset) changedFields.push('temporaryPasswordReset');
  if (!account && passwordReset) changedFields.push('accountCreated');
  database.exec('BEGIN');
  try {
    database.prepare('UPDATE clientes SET nombre_contacto = ?, correo = ?, telefono = ?, razon_social = ?, tipo_documento = ?, numero_documento = ?, direccion = ?, departamento = ?, provincia = ?, distrito = ? WHERE id = ?').run(data.name, data.email, data.phone || null, data.company || null, data.documentType || null, data.documentNumber || null, data.address || null, data.department || null, data.province || null, data.district || null, id);
    if (account) {
      database.prepare('UPDATE usuarios SET correo = ? WHERE id = ?').run(data.email, account.id);
      if (passwordReset) database.prepare('UPDATE usuarios SET contrasena_hash = ?, requiere_cambio_contrasena = 1, activo = 1 WHERE id = ?').run(hashPassword(data.temporaryPassword), account.id);
    } else if (passwordReset) {
      database.prepare("INSERT INTO usuarios (id_cliente, correo, contrasena_hash, rol, requiere_cambio_contrasena) VALUES (?, ?, ?, 'cliente', 1)").run(id, data.email, hashPassword(data.temporaryPassword));
    }
    if (changedFields.length) recordAuditEvent(actor, 'cliente', id, 'modificado', changedFields);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return listClients().find((item) => item.id === Number(id));
}
function deleteClient(id, actor) { database.exec('BEGIN'); try { const result = database.prepare('UPDATE clientes SET activo = 0 WHERE id = ? AND activo = 1').run(id); if (result.changes) { database.prepare("UPDATE usuarios SET activo = 0 WHERE id_cliente = ? AND rol = 'cliente'").run(id); database.prepare("INSERT INTO configuracion_empresa (id, clientes_historicos, fecha_actualizacion) VALUES (1, 1, CURRENT_TIMESTAMP) ON CONFLICT(id) DO UPDATE SET clientes_historicos = clientes_historicos + 1, fecha_actualizacion = CURRENT_TIMESTAMP").run(); recordAuditEvent(actor, 'cliente', id, 'desactivado', ['active', 'accountAccess']); } database.exec('COMMIT'); return result.changes > 0; } catch (error) { database.exec('ROLLBACK'); throw error; } }
function reactivateClient(id, actor) {
  database.exec('BEGIN');
  try {
    const result = database.prepare('UPDATE clientes SET activo = 1 WHERE id = ? AND activo = 0').run(id);
    if (!result.changes) { database.exec('COMMIT'); return null; }
    database.prepare("UPDATE usuarios SET activo = 1 WHERE id_cliente = ? AND rol = 'cliente'").run(id);
    recordAuditEvent(actor, 'cliente', id, 'reactivado', ['active', 'accountAccess']);
    database.exec('COMMIT');
    return listClients().find((client) => client.id === Number(id)) || null;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function nextSalesUserCode() { const rows = database.prepare('SELECT codigo_usuario AS code FROM perfiles_ventas').all(); const highest = rows.reduce((max, row) => Math.max(max, Number(String(row.code).match(/^VEN-(\d+)$/i)?.[1]) || 0), 0); return `VEN-${String(highest + 1).padStart(4, '0')}`; }
// Registra un usuario de ventas con sus datos de acceso.
function createSalesUser(data, actor) {
  database.exec('BEGIN');
  try {
    const existing = database.prepare('SELECT id, rol, activo FROM usuarios WHERE lower(correo) = lower(?)').get(data.email);
    if (existing && (existing.rol !== 'ventas' || existing.activo)) throw new Error('Ese correo ya pertenece a otra cuenta.');
    let userId;
    if (existing) {
      userId = existing.id;
      database.prepare("UPDATE usuarios SET correo = ?, contrasena_hash = ?, requiere_cambio_contrasena = 1, activo = 1 WHERE id = ? AND rol = 'ventas'").run(data.email, hashPassword(data.temporaryPassword), userId);
      const profile = database.prepare('SELECT id FROM perfiles_ventas WHERE id_usuario = ?').get(userId);
      if (profile) database.prepare('UPDATE perfiles_ventas SET nombre = ?, telefono = ?, numero_documento = ? WHERE id_usuario = ?').run(data.name, data.phone, data.documentNumber, userId);
      else database.prepare('INSERT INTO perfiles_ventas (id_usuario, nombre, codigo_usuario, telefono, numero_documento) VALUES (?, ?, ?, ?, ?)').run(userId, data.name, nextSalesUserCode(), data.phone, data.documentNumber);
    } else {
      userId = Number(database.prepare("INSERT INTO usuarios (correo, contrasena_hash, rol, requiere_cambio_contrasena) VALUES (?, ?, 'ventas', 1)").run(data.email, hashPassword(data.temporaryPassword)).lastInsertRowid);
      database.prepare('INSERT INTO perfiles_ventas (id_usuario, nombre, codigo_usuario, telefono, numero_documento) VALUES (?, ?, ?, ?, ?)').run(userId, data.name, nextSalesUserCode(), data.phone, data.documentNumber);
    }
    recordAuditEvent(actor, 'usuario_ventas', userId, existing ? 'reactivado' : 'creado', ['name', 'email', 'phone', 'documentNumber', ...(existing ? ['active'] : []), 'temporaryPasswordSet']);
    database.exec('COMMIT');
    const user = listSalesUsers().find((item) => item.id === userId);
    return existing ? { ...user, reactivated: true } : user;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function listSalesUsers() { return database.prepare("SELECT u.id, pv.nombre AS name, u.correo AS email, pv.codigo_usuario AS userCode, pv.telefono AS phone, pv.numero_documento AS documentNumber, u.fecha_creacion AS createdAt FROM usuarios u JOIN perfiles_ventas pv ON pv.id_usuario = u.id WHERE u.rol = 'ventas' AND u.activo = 1 ORDER BY u.id DESC").all(); }
function listInactiveSalesUsers() { return database.prepare("SELECT u.id, pv.nombre AS name, u.correo AS email, pv.codigo_usuario AS userCode, pv.telefono AS phone, pv.numero_documento AS documentNumber, u.fecha_creacion AS createdAt FROM usuarios u JOIN perfiles_ventas pv ON pv.id_usuario = u.id WHERE u.rol = 'ventas' AND u.activo = 0 ORDER BY u.id DESC").all(); }
function reactivateSalesUser(id, actor) {
  database.exec('BEGIN');
  try {
    const result = database.prepare("UPDATE usuarios SET activo = 1 WHERE id = ? AND rol = 'ventas' AND activo = 0").run(id);
    if (!result.changes) { database.exec('COMMIT'); return null; }
    recordAuditEvent(actor, 'usuario_ventas', id, 'reactivado', ['active']);
    database.exec('COMMIT');
    return listSalesUsers().find((user) => user.id === Number(id)) || null;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function updateSalesUser(id, data, actor) {
  if (database.prepare('SELECT id FROM usuarios WHERE correo = ? AND id <> ?').get(data.email, id)) throw new Error('Ese correo ya pertenece a otra cuenta.');
  const passwordReset = typeof data.temporaryPassword === 'string' && data.temporaryPassword.length > 0;
  const user = database.prepare("SELECT u.id, u.correo AS email, pv.nombre AS name, pv.telefono AS phone, pv.numero_documento AS documentNumber FROM usuarios u LEFT JOIN perfiles_ventas pv ON pv.id_usuario = u.id WHERE u.id = ? AND u.rol = 'ventas' AND u.activo = 1").get(id);
  if (!user) return null;
  const next = { name: data.name, email: data.email, phone: data.phone, documentNumber: data.documentNumber };
  const changedFields = Object.keys(next).filter((field) => String(user[field] ?? '') !== String(next[field] ?? ''));
  if (passwordReset) changedFields.push('temporaryPasswordReset');
  database.exec('BEGIN');
  try {
    if (passwordReset) database.prepare('UPDATE usuarios SET correo = ?, contrasena_hash = ?, requiere_cambio_contrasena = 1 WHERE id = ?').run(data.email, hashPassword(data.temporaryPassword), id);
    else database.prepare('UPDATE usuarios SET correo = ? WHERE id = ?').run(data.email, id);
    database.prepare('UPDATE perfiles_ventas SET nombre = ?, telefono = ?, numero_documento = ? WHERE id_usuario = ?').run(data.name, data.phone, data.documentNumber, id);
    if (changedFields.length) recordAuditEvent(actor, 'usuario_ventas', id, 'modificado', changedFields);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return listSalesUsers().find((salesUser) => salesUser.id === Number(id));
}
function deleteSalesUser(id, actor) {
  database.exec('BEGIN');
  try {
    const result = database.prepare("UPDATE usuarios SET activo = 0 WHERE id = ? AND rol = 'ventas' AND activo = 1").run(id);
    if (result.changes) recordAuditEvent(actor, 'usuario_ventas', id, 'desactivado', ['active']);
    database.exec('COMMIT');
    return result.changes > 0;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
// Comprueba las credenciales y obtiene el usuario correspondiente.
function authenticate(email, password) { const normalizedEmail = String(email || '').trim(); const user = database.prepare('SELECT id, id_cliente AS clientId, correo AS email, contrasena_hash AS passwordHash, rol AS role, requiere_cambio_contrasena AS mustChangePassword FROM usuarios WHERE lower(correo) = lower(?) AND activo = 1').get(normalizedEmail); if (!user || !verifyPassword(password, user.passwordHash)) return null; return { id: user.id, clientId: user.clientId, email: user.email, role: user.role, mustChangePassword: Boolean(user.mustChangePassword) }; }
function changeOwnPassword(userId, role, password, actor) {
  database.exec('BEGIN');
  try {
    const result = database.prepare('UPDATE usuarios SET contrasena_hash = ?, requiere_cambio_contrasena = 0 WHERE id = ? AND rol = ? AND activo = 1').run(hashPassword(password), userId, role);
    if (result.changes) {
      const clientId = role === 'cliente' ? database.prepare('SELECT id_cliente AS id FROM usuarios WHERE id = ?').get(userId)?.id : null;
      recordAuditEvent(actor, role === 'ventas' ? 'usuario_ventas' : 'cliente', role === 'ventas' ? userId : clientId, 'modificado', ['passwordChanged']);
    }
    database.exec('COMMIT');
    return result.changes > 0;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function getClientById(id) { return database.prepare(`SELECT ${clientFields} FROM clientes WHERE id = ? AND activo = 1`).get(id); }
function updateOwnClient(id, data, actor) { const current = getClientById(id); return current && updateClient(id, { ...current, ...data }, actor); }
function listQuoteItems(quoteId) { return database.prepare('SELECT dc.id, dc.descripcion_producto AS product, dc.cantidad AS quantity, dc.precio_unitario AS price, COALESCE(um.abreviatura, \'\') AS unit FROM detalle_cotizaciones dc LEFT JOIN unidades_medida um ON um.id = dc.id_unidad_medida WHERE dc.id_cotizacion = ? ORDER BY dc.id').all(quoteId); }
function listOrderItems(orderId) { return database.prepare('SELECT dp.id, dp.descripcion_producto AS product, dp.cantidad AS quantity, dp.precio_unitario AS price, COALESCE(um.abreviatura, \'\') AS unit FROM detalle_pedidos dp LEFT JOIN unidades_medida um ON um.id = dp.id_unidad_medida WHERE dp.id_pedido = ? ORDER BY dp.id').all(orderId); }
// Valida los productos y cantidades de cotizaciones o pedidos.
function normalizeItems(data, { useReferencePrice = false } = {}) { const source = Array.isArray(data.items) ? data.items : data.product ? [{ product: data.product, quantity: data.quantity || 1, price: data.price, unit: data.unit }] : []; if (!source.length) throw new Error('Agrega al menos un producto.'); return source.map((item) => { const product = database.prepare('SELECT id, nombre, precio_referencial, id_unidad_medida FROM productos WHERE nombre = ? AND activo = 1').get(String(item.product || '').trim()); if (!product) throw new Error('Selecciona productos válidos.'); const quantity = Number(item.quantity); if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('La cantidad de cada producto debe ser mayor que cero.'); const hasPrice = item.price !== undefined && item.price !== null && String(item.price).trim() !== ''; const price = useReferencePrice && !hasPrice ? Number(product.precio_referencial || 0) : Number(item.price); if (!Number.isFinite(price) || price < 0) throw new Error('Ingresa un precio válido para cada producto.'); const unitId = item.unit ? getUnitByAbbreviation(item.unit) : product.id_unidad_medida; if (!unitId) throw new Error('Selecciona una unidad de medida válida para cada producto.'); return { product, quantity, price, unitId }; }); }
function replaceQuoteItems(quoteId, data) { const items = normalizeItems(data, { useReferencePrice: true }); database.prepare('DELETE FROM detalle_cotizaciones WHERE id_cotizacion = ?').run(quoteId); const insert = database.prepare('INSERT INTO detalle_cotizaciones (id_cotizacion, id_producto, descripcion_producto, cantidad, precio_unitario, id_unidad_medida) VALUES (?, ?, ?, ?, ?, ?)'); items.forEach((item) => insert.run(quoteId, item.product.id, item.product.nombre, item.quantity, item.price, item.unitId)); }
// Consulta las cotizaciones que pertenecen al cliente.
function listQuotesByClient(clientId) { return listQuotes().filter((quote) => quote.clientId === Number(clientId)); }
function updateOwnQuote(quoteId, clientId, data) { const quote = database.prepare('SELECT id FROM cotizaciones WHERE id = ? AND id_cliente = ? AND estado = ?').get(quoteId, clientId, 'Pendiente'); if (!quote) return null; database.exec('BEGIN'); try { database.prepare('UPDATE cotizaciones SET observaciones = ? WHERE id = ?').run(data.message || '', quoteId); replaceQuoteItems(quoteId, data); database.exec('COMMIT'); } catch (error) { database.exec('ROLLBACK'); throw error; } return listQuotesByClient(clientId).find((item) => item.id === quoteId); }
function updateQuoteAdmin(quoteId, data) { const quote = database.prepare('SELECT id_cliente AS clientId FROM cotizaciones WHERE id = ?').get(quoteId); return quote ? updateOwnQuote(quoteId, quote.clientId, data) : null; }
function listOrdersByClient(clientId) { return listOrders().filter((order) => order.clientId === Number(clientId)); }

// Prepara datos básicos del catálogo sin crear administradores con credenciales predeterminadas.
function initializeData() {
  const unitId = getDefaultUnit();
  if (!database.prepare('SELECT id FROM productos LIMIT 1').get()) {
    const initial = [
      ['PRD-0001', 'Producto Industrial A', 'Línea industrial', 'Solución resistente para operaciones exigentes.', 0, '⚙️'],
      ['PRD-0002', 'Producto Técnico B', 'Línea técnica', 'Diseñado para rendimiento y precisión.', 0, '🔩'],
      ['PRD-0003', 'Producto Profesional C', 'Línea profesional', 'Calidad confiable para tu negocio.', 0, '🧰'],
    ];
    const insert = database.prepare('INSERT INTO productos (codigo_erp, nombre, descripcion, precio_referencial, id_categoria, id_unidad_medida, imagen_url) VALUES (?, ?, ?, ?, ?, ?, ?)');
    initial.forEach(([code, name, category, description, price, image]) => insert.run(code, name, description, price, getOrCreateCategory(category), unitId, image));
  }
  if (!database.prepare('SELECT id FROM pedidos LIMIT 1').get()) {
    const customerId = getOrCreateCustomer('Cliente de ejemplo', 'cliente@ejemplo.com');
    const product = database.prepare('SELECT id, nombre FROM productos LIMIT 1').get();
    const orderId = Number(database.prepare("INSERT INTO pedidos (codigo, id_cliente, estado, fecha_estimada_entrega) VALUES ('PED-1001', ?, 'Pedido en camino', date('now', '+7 days'))").run(customerId).lastInsertRowid);
    database.prepare('INSERT INTO detalle_pedidos (id_pedido, id_producto, descripcion_producto, cantidad, precio_unitario, id_unidad_medida) VALUES (?, ?, ?, 1, 0, ?)').run(orderId, product.id, product.nombre, unitId);
    database.prepare("INSERT INTO historial_estados_pedido (id_pedido, estado, comentario) VALUES (?, 'Pedido en camino', 'Pedido inicial de prueba')").run(orderId);
  }
  const customer = database.prepare('SELECT id, correo FROM clientes WHERE correo = ?').get('cliente@ejemplo.com');
  if (customer && !database.prepare('SELECT id FROM usuarios WHERE correo = ?').get(customer.correo)) database.prepare('INSERT INTO usuarios (id_cliente, correo, contrasena_hash, rol) VALUES (?, ?, ?, ?)').run(customer.id, customer.correo, hashPassword('cliente123'), 'cliente');
}
function initializeTimeline() { if (database.prepare('SELECT id FROM hitos_historia LIMIT 1').get()) return; const insert = database.prepare('INSERT INTO hitos_historia (anio, titulo, descripcion) VALUES (?, ?, ?)'); [[2005, 'Inicio de operaciones', 'Comenzamos nuestra trayectoria con el compromiso de brindar soluciones confiables y una atención cercana.'], [2015, 'Crecimiento y consolidación', 'Fortalecimos nuestra presencia, ampliando el catálogo y construyendo relaciones duraderas con nuevos clientes.'], [2022, 'Una nueva etapa', 'Incorporamos nuevas líneas de productos y fortalecimos el equipo comercial para acompañar mejor cada necesidad.'], [2025, 'Transformación digital', 'Dimos un paso hacia una atención más ágil con herramientas digitales para cotizaciones, pedidos y seguimiento.']].forEach((item) => insert.run(...item)); }
function removeDefaultBanners() { database.prepare("DELETE FROM banners_publicitarios WHERE imagen_url IS NULL AND titulo IN ('Soluciones para impulsar tu negocio', 'Atención comercial personalizada', 'Confianza que acompaña tu crecimiento')").run(); }
function initializeAttentionPoints() { if (database.prepare('SELECT id FROM puntos_atencion LIMIT 1').get()) return; const insert = database.prepare('INSERT INTO puntos_atencion (nombre, direccion, horario_atencion) VALUES (?, ?, ?)'); [['Tarapoto Tienda', 'Jr. Cabo Alberto Leveau 264, Tarapoto'], ['Tarapoto Tienda', 'Jr. Santa Rosa 481, Tarapoto'], ['Tarapoto Oficina Principal', 'Av. Vía de Evitamiento 1846, Tarapoto'], ['Tarapoto Tienda', 'Av. Illo 601, Tarapoto'], ['Tarapoto Almacén principal', 'Av. Vía de Evitamiento 1590, Tarapoto'], ['Yurimaguas Tienda', 'Jr. José Riera 136, Yurimaguas'], ['Yurimaguas Tienda', 'Calle Monseñor Atanasio Jáuregui 528, Yurimaguas'], ['Yurimaguas Tienda', 'Calle Teniente César López 627, Yurimaguas']].forEach((item) => insert.run(...item, '7am a 6pm')); }

function listCategories() { return database.prepare('SELECT c.id, c.nombre AS name, c.descripcion AS description, c.id_categoria_padre AS parentId, p.nombre AS parentName, c.imagen_url AS image FROM categorias_producto c LEFT JOIN categorias_producto p ON p.id = c.id_categoria_padre WHERE c.activo = 1 ORDER BY COALESCE(c.id_categoria_padre, c.id), c.nombre').all().map((item) => ({ ...item, image: publicImageUrl(item.image) })); }
function listInactiveCategories() { return database.prepare('SELECT c.id, c.nombre AS name, c.descripcion AS description, c.id_categoria_padre AS parentId, p.nombre AS parentName, c.imagen_url AS image FROM categorias_producto c LEFT JOIN categorias_producto p ON p.id = c.id_categoria_padre WHERE c.activo = 0 ORDER BY c.nombre').all().map((item) => ({ ...item, image: publicImageUrl(item.image) })); }
// Resume las categorías y productos del catálogo público.
function listCatalogSummary() { return { categories: database.prepare("SELECT c.id, c.nombre AS name, c.descripcion AS description, CASE WHEN c.imagen_url IS NOT NULL AND c.imagen_url <> '' THEN 1 ELSE 0 END AS hasImage, (SELECT COUNT(*) FROM productos p WHERE p.id_categoria = c.id AND p.activo = 1) AS productCount FROM categorias_producto c WHERE c.activo = 1 ORDER BY c.nombre").all(), products: database.prepare("SELECT p.id, p.nombre AS name, p.id_categoria AS categoryId, COALESCE(um.abreviatura, 'UND') AS unit FROM productos p LEFT JOIN unidades_medida um ON um.id = p.id_unidad_medida WHERE p.activo = 1 ORDER BY p.id").all() }; }
function listCatalogProducts(categoryId) { return listProducts().filter((product) => Number(product.categoryId) === Number(categoryId)); }
function getCategoryImage(categoryId) { return database.prepare('SELECT imagen_url AS image FROM categorias_producto WHERE id = ? AND activo = 1').get(Number(categoryId))?.image || null; }
function getCategory(categoryId) { return database.prepare('SELECT id FROM categorias_producto WHERE id = ? AND activo = 1').get(Number(categoryId)); }
// Registra una categoría nueva del catálogo.
function createCategory(data, actor) {
  const existing = database.prepare('SELECT id, activo, imagen_url AS image FROM categorias_producto WHERE nombre = ? COLLATE NOCASE').get(data.name);
  if (existing?.activo) throw new Error('Ya existe una categoría activa con ese nombre.');
  if (existing) {
    const image = data.image ? replaceMediaImage(existing.image, data.image, 'categories') : existing.image;
    database.exec('BEGIN');
    try {
      database.prepare('UPDATE categorias_producto SET nombre = ?, descripcion = ?, imagen_url = ?, activo = 1 WHERE id = ? AND activo = 0').run(data.name, data.description || null, image, existing.id);
      recordAuditEvent(actor, 'categoria', existing.id, 'reactivado', ['name', 'description', 'image', 'active']);
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
    const category = listCategories().find((item) => item.id === existing.id);
    return { ...category, reactivated: true };
  }
  const image = saveMediaImage(data.image, 'categories');
  database.exec('BEGIN');
  let id;
  try {
    id = Number(database.prepare('INSERT INTO categorias_producto (nombre, descripcion, id_categoria_padre, imagen_url) VALUES (?, ?, NULL, ?)').run(data.name, data.description || null, image).lastInsertRowid);
    recordAuditEvent(actor, 'categoria', id, 'creado', ['name', 'description', 'image']);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return listCategories().find((category) => category.id === id);
}
function reactivateCategory(id, actor) {
  database.exec('BEGIN');
  try {
    const result = database.prepare('UPDATE categorias_producto SET activo = 1 WHERE id = ? AND activo = 0').run(id);
    if (!result.changes) { database.exec('COMMIT'); return null; }
    recordAuditEvent(actor, 'categoria', id, 'reactivado', ['active']);
    database.exec('COMMIT');
    return listCategories().find((category) => category.id === Number(id)) || null;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function updateCategory(id, data, actor) {
  const current = database.prepare('SELECT nombre AS name, descripcion AS description, imagen_url AS image FROM categorias_producto WHERE id = ? AND activo = 1').get(id);
  if (!current) return null;
  const image = replaceMediaImage(current.image, data.image, 'categories');
  const next = { name: data.name, description: data.description || null, image };
  const fields = Object.keys(next).filter((field) => String(current[field] || '') !== String(next[field] || ''));
  database.exec('BEGIN');
  try {
    const result = database.prepare('UPDATE categorias_producto SET nombre = ?, descripcion = ?, id_categoria_padre = NULL, imagen_url = ? WHERE id = ? AND activo = 1').run(data.name, data.description || null, image, id);
    if (result.changes && fields.length) recordAuditEvent(actor, 'categoria', id, 'modificado', fields);
    database.exec('COMMIT');
    return result.changes ? listCategories().find((category) => category.id === Number(id)) : null;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function deleteCategory(id, actor) {
  if (database.prepare('SELECT id FROM productos WHERE id_categoria = ? AND activo = 1 LIMIT 1').get(id)) throw new Error('No puedes eliminar una categoría que tiene productos asociados. Reasigna o elimina primero sus productos.');
  database.exec('BEGIN');
  try {
    const result = database.prepare('UPDATE categorias_producto SET activo = 0 WHERE id = ? AND activo = 1').run(id);
    if (result.changes) recordAuditEvent(actor, 'categoria', id, 'desactivado', ['active']);
    database.exec('COMMIT');
    return result.changes > 0;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function syncErpProducts(products, { completeSnapshot = true } = {}) {
  if (!Array.isArray(products) || products.length === 0) {
    const error = new Error('El ERP no devolvió productos; no se modificó el catálogo local.');
    error.statusCode = 502;
    error.code = 'ERP_EMPTY_PRODUCTS';
    throw error;
  }

  const normalizedProducts = products.map((product) => {
    const code = String(product.code ?? '').trim();
    const name = String(product.name ?? '').trim();
    const referencePrice = product.referencePrice === null ? null : Number(product.referencePrice);
    if (!code || !name || (referencePrice !== null && (!Number.isFinite(referencePrice) || referencePrice < 0))) {
      throw new Error('El ERP devolvió un producto con código, nombre o precio no válido.');
    }
    return { code, name, referencePrice };
  });
  if (new Set(normalizedProducts.map((product) => product.code)).size !== normalizedProducts.length) {
    throw new Error('El ERP devolvió códigos de producto duplicados; no se modificó la base local.');
  }

  const syncedAt = new Date().toISOString();
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  let archivedLocalProducts = 0;
  const previousSync = database.prepare('SELECT id, completo FROM sincronizacion_productos_erp WHERE id = 1').get();
  const findProduct = database.prepare(`SELECT id, nombre, precio_referencial AS referencePrice, activo, estado,
    fecha_sincronizacion_erp AS syncedAt FROM productos WHERE codigo_erp = ?`);
  const insertProduct = database.prepare(`INSERT INTO productos
    (codigo_erp, nombre, precio_referencial, activo, estado, presente_en_erp, fecha_sincronizacion_erp)
    VALUES (?, ?, ?, 0, 'en revisión', 1, ?)`);
  const updateProduct = database.prepare(`UPDATE productos SET nombre = ?, precio_referencial = ?,
    estado = ?, presente_en_erp = 1, fecha_sincronizacion_erp = ?, fecha_actualizacion = CURRENT_TIMESTAMP
    WHERE id = ?`);

  database.exec('BEGIN IMMEDIATE');
  try {
    if (completeSnapshot) database.prepare('UPDATE productos SET presente_en_erp = 0').run();
    for (const product of normalizedProducts) {
      const current = findProduct.get(product.code);
      const referencePrice = product.referencePrice ?? 0;
      const fieldsChanged = !current
        || current.nombre !== product.name
        || Number(current.referencePrice) !== referencePrice;

      if (current) {
        updateProduct.run(product.name, referencePrice, current.activo ? 'activo' : current.estado, syncedAt, current.id);
        if (!current.syncedAt) inserted += 1;
        else if (fieldsChanged) updated += 1;
        else unchanged += 1;
      } else {
        insertProduct.run(product.code, product.name, referencePrice, syncedAt);
        inserted += 1;
      }
    }

    if (completeSnapshot && (!previousSync || !previousSync.completo)) {
      archivedLocalProducts = database.prepare(`UPDATE productos
        SET activo = 0, estado = 'inactivo', fecha_actualizacion = CURRENT_TIMESTAMP
        WHERE activo = 1 AND presente_en_erp = 0`).run().changes;
    }
    if (completeSnapshot) {
      database.prepare(`UPDATE productos SET estado = 'inactivo'
        WHERE estado = 'en revisión' AND presente_en_erp = 0`).run();
    }

    database.prepare(`INSERT INTO sincronizacion_productos_erp
      (id, fecha_sincronizacion, total, nuevos, actualizados, sin_cambios, productos_locales_archivados, completo)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        fecha_sincronizacion = excluded.fecha_sincronizacion,
        total = excluded.total,
        nuevos = excluded.nuevos,
        actualizados = excluded.actualizados,
        sin_cambios = excluded.sin_cambios,
        productos_locales_archivados = excluded.productos_locales_archivados,
        completo = excluded.completo`)
      .run(syncedAt, normalizedProducts.length, inserted, updated, unchanged, archivedLocalProducts, Number(completeSnapshot));
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }

  return {
    total: normalizedProducts.length,
    inserted,
    updated,
    unchanged,
    archivedLocalProducts,
    completeSnapshot,
    syncedAt,
  };
}
function getErpProductSyncStatus() {
  const status = database.prepare(`SELECT fecha_sincronizacion AS syncedAt, total, nuevos AS inserted,
    actualizados AS updated, sin_cambios AS unchanged, productos_locales_archivados AS archivedLocalProducts,
    completo AS completeSnapshot
    FROM sincronizacion_productos_erp WHERE id = 1`).get();
  const pending = database.prepare("SELECT COUNT(*) AS total FROM productos WHERE estado = 'en revisión' AND presente_en_erp = 1").get().total;
  return { ...(status || { syncedAt: null, total: 0, inserted: 0, updated: 0, unchanged: 0, archivedLocalProducts: 0, completeSnapshot: false }), pending };
}
function listSyncedErpProducts(limit = 20) {
  const safeLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 20)));
  return database.prepare(`SELECT codigo_erp AS code, nombre AS name, precio_referencial AS referencePrice,
    estado AS status, presente_en_erp AS presentInErp, descripcion AS description,
    id_categoria AS categoryId, imagen_url AS image, fecha_sincronizacion_erp AS syncedAt
    FROM productos WHERE fecha_sincronizacion_erp IS NOT NULL
    ORDER BY nombre COLLATE NOCASE LIMIT ?`).all(safeLimit);
}
function listErpProductsForExport(erpSourceProducts) {
  const savedProducts = database.prepare(`SELECT * FROM (
    SELECT
      p.estado AS status,
      p.codigo_erp AS erpCode,
      CASE WHEN p.fecha_sincronizacion_erp IS NULL THEN NULL ELSE p.nombre END AS erpName,
      '' AS erpDescription,
      CASE WHEN p.fecha_sincronizacion_erp IS NULL THEN NULL ELSE p.precio_referencial END AS erpPrice,
      CASE WHEN p.fecha_sincronizacion_erp IS NULL OR p.presente_en_erp = 0 THEN 'No' ELSE 'Sí' END AS presentInErp,
      CASE WHEN p.fecha_sincronizacion_erp IS NULL THEN 'No sincronizado'
        WHEN p.estado = 'en revisión' THEN 'Pendiente de revisión'
        WHEN p.estado = 'inactivo' THEN 'Inactivo'
        ELSE 'Vinculado' END AS linkStatus,
      p.fecha_sincronizacion_erp AS erpSyncedAt,
      p.id AS webProductId, p.codigo_erp AS webCode, p.nombre AS webName,
      p.precio_referencial AS webPrice, p.descripcion AS webDescription,
      p.id_categoria AS webCategoryId, c.nombre AS webCategory,
      p.id_unidad_medida AS webUnitId, um.nombre AS webUnit,
      um.abreviatura AS webUnitAbbreviation, p.imagen_url AS webImage,
      CASE WHEN p.activo = 1 THEN 'Sí' ELSE 'No' END AS webActive,
      p.fecha_creacion AS webCreatedAt, p.fecha_actualizacion AS webUpdatedAt
    FROM productos p
    LEFT JOIN categorias_producto c ON c.id = p.id_categoria
    LEFT JOIN unidades_medida um ON um.id = p.id_unidad_medida
  ) ORDER BY COALESCE(erpName, webName) COLLATE NOCASE, erpCode, webProductId`).all()
    .map((product) => ({ ...product, webImage: publicImageUrl(product.webImage) }));
  if (!Array.isArray(erpSourceProducts)) return savedProducts;

  const savedByCode = new Map();
  for (const product of savedProducts) {
    if (product.erpCode) savedByCode.set(String(product.erpCode), product);
  }
  const liveErpCodes = new Set();
  const liveProducts = erpSourceProducts.map((sourceProduct) => {
    const code = String(sourceProduct.code ?? '').trim();
    liveErpCodes.add(code);
    const saved = savedByCode.get(code);
    return {
      ...(saved || {}),
      status: saved?.status || 'en revisión',
      erpCode: code,
      erpName: sourceProduct.name || '',
      erpDescription: sourceProduct.description || '',
      erpPrice: sourceProduct.referencePrice ?? null,
      presentInErp: 'Sí',
      linkStatus: saved?.linkStatus || 'Pendiente de revisión',
      erpSyncedAt: saved?.erpSyncedAt || null,
      webCode: code,
    };
  });
  const historicalProducts = savedProducts.filter((product) => !product.erpCode
    || !liveErpCodes.has(String(product.erpCode)))
    .map((product) => ({
      ...product,
      presentInErp: 'No',
    }));
  return [...liveProducts, ...historicalProducts];
}
function spreadsheetProductError(rowNumber, message) {
  const error = new Error(`Fila ${rowNumber}: ${message}`);
  error.statusCode = 400;
  return error;
}
function normalizeSpreadsheetImage(image, rowNumber) {
  const value = String(image || '').trim();
  if (value.length > 2048) throw spreadsheetProductError(rowNumber, 'la referencia de imagen supera el máximo de 2048 caracteres.');
  if (isMediaReference(value) && mediaReference(value).startsWith('media/products/')) return mediaReference(value);
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return value;
  } catch {}
  if (value.length <= 32 && !/[\/\\<>\u0000-\u001f]/.test(value) && !/^(?:javascript|data):/i.test(value)) return value;
  throw spreadsheetProductError(rowNumber, '«Imagen web» debe ser una URL HTTP(S), una ruta de imagen de producto o un símbolo corto.');
}
function updateProductsFromErpWorkbook(updates, actor) {
  if (!Array.isArray(updates)) throw new Error('El Excel no contiene una lista de productos válida.');
  if (updates.length > 10000) throw new Error('El Excel supera el máximo de 10000 productos por actualización.');

  const findProduct = database.prepare(`SELECT id, descripcion, id_categoria AS categoryId,
    id_unidad_medida AS unitId, imagen_url AS image, activo, estado FROM productos WHERE id = ?`);
  const findCategory = database.prepare('SELECT id FROM categorias_producto WHERE nombre = ? COLLATE NOCASE AND activo = 1');
  const findUnit = database.prepare('SELECT id FROM unidades_medida WHERE nombre = ? COLLATE NOCASE AND activo = 1');
  const findCategoryStatus = database.prepare('SELECT activo FROM categorias_producto WHERE id = ?');
  const updateProduct = database.prepare(`UPDATE productos SET descripcion = ?, id_categoria = ?,
    id_unidad_medida = ?, imagen_url = ?, activo = ?, estado = ?, fecha_actualizacion = CURRENT_TIMESTAMP
    WHERE id = ?`);
  const seenIds = new Set();
  let updated = 0;
  let unchanged = 0;

  database.exec('BEGIN IMMEDIATE');
  try {
    for (const [index, item] of updates.entries()) {
      const rowNumber = Number(item.rowNumber) || index + 2;
      const id = Number(item.id);
      if (!Number.isSafeInteger(id) || id < 1) throw spreadsheetProductError(rowNumber, '«ID producto web» debe ser un entero positivo.');
      if (seenIds.has(id)) throw spreadsheetProductError(rowNumber, `el ID de producto ${id} aparece más de una vez.`);
      seenIds.add(id);

      const current = findProduct.get(id);
      if (!current) throw spreadsheetProductError(rowNumber, `no existe el producto web con ID ${id}.`);

      let description = current.descripcion;
      let categoryId = current.categoryId;
      let unitId = current.unitId;
      let image = current.image;
      let active = current.activo;
      let status = current.estado;
      const changedFields = [];

      if (Object.hasOwn(item, 'description')) {
        description = String(item.description).trim();
        if (description.length > 10000) throw spreadsheetProductError(rowNumber, '«Descripción web» supera el máximo de 10000 caracteres.');
      }
      if (Object.hasOwn(item, 'category')) {
        const category = findCategory.get(String(item.category).trim());
        if (!category) throw spreadsheetProductError(rowNumber, `la categoría «${item.category}» no existe o está inactiva.`);
        categoryId = category.id;
      }
      if (Object.hasOwn(item, 'unit')) {
        const unit = findUnit.get(String(item.unit).trim());
        if (!unit) throw spreadsheetProductError(rowNumber, `la unidad «${item.unit}» no existe o está inactiva.`);
        unitId = unit.id;
      }
      if (Object.hasOwn(item, 'image')) image = normalizeSpreadsheetImage(item.image, rowNumber);
      if (Object.hasOwn(item, 'active')) {
        if (typeof item.active !== 'boolean') throw spreadsheetProductError(rowNumber, '«Activo en web» debe ser Sí o No.');
        active = Number(item.active);
        if (item.active) {
          if (!categoryId) throw spreadsheetProductError(rowNumber, 'asigna una categoría antes de activar el producto.');
          if (!findCategoryStatus.get(categoryId)?.activo) {
            throw spreadsheetProductError(rowNumber, 'la categoría debe estar activa antes de activar el producto.');
          }
          if (!image) throw spreadsheetProductError(rowNumber, 'asigna una imagen antes de activar el producto.');
          status = 'activo';
        } else if (current.activo) {
          status = 'inactivo';
        }
      }

      if (description !== current.descripcion) changedFields.push('description');
      if (categoryId !== current.categoryId) changedFields.push('categoryId');
      if (unitId !== current.unitId) changedFields.push('unit');
      if (image !== current.image) changedFields.push('image');
      if (active !== current.activo) changedFields.push('active');
      if (status !== current.estado) changedFields.push('status');
      if (!changedFields.length) {
        unchanged += 1;
        continue;
      }

      updateProduct.run(description, categoryId, unitId, image, active, status, id);
      recordAuditEvent(actor, 'producto', id, 'modificado', changedFields);
      updated += 1;
    }
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }

  return { processed: updates.length, updated, unchanged };
}
function importProductImagesByErpCode(images, actor) {
  if (!Array.isArray(images)) throw new Error('El ZIP no contiene una lista de imágenes válida.');
  const normalizeCode = (value) => String(value || '').replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  const productsByCode = new Map();
  const ambiguousCodes = new Set();
  const numericProductsByCode = new Map();
  const ambiguousNumericCodes = new Set();
  for (const product of database.prepare(`SELECT id, codigo_erp AS code, imagen_url AS image
    FROM productos WHERE codigo_erp IS NOT NULL AND codigo_erp <> ''`).all()) {
    const erpCode = String(product.code || '').trim();
    const numericCode = normalizeCode(erpCode);
    if (!numericCode) continue;
    if (productsByCode.has(numericCode)) ambiguousCodes.add(numericCode);
    else productsByCode.set(numericCode, product);
    if (/^\d+$/.test(erpCode)) {
      if (numericProductsByCode.has(erpCode)) ambiguousNumericCodes.add(erpCode);
      else numericProductsByCode.set(erpCode, product);
    }
  }

  const seenCodes = new Set();
  const seenProductIds = new Set();
  const replacements = [];
  const unmatched = [];
  let unchanged = 0;
  for (const image of images) {
    const numericCode = String(image.numericCode || '');
    if (!/^\d+$/.test(numericCode)) {
      const error = new Error('Una imagen del ZIP no tiene un código numérico válido.');
      error.statusCode = 400;
      throw error;
    }
    if (seenCodes.has(numericCode)) {
      const error = new Error(`El ZIP contiene más de una imagen para el código numérico ${numericCode}.`);
      error.statusCode = 400;
      throw error;
    }
    seenCodes.add(numericCode);
    if (ambiguousNumericCodes.has(numericCode)) {
      const error = new Error(`El código numérico ${numericCode} corresponde a más de un código ERP numérico. No se actualizaron las imágenes.`);
      error.statusCode = 400;
      throw error;
    }
    const fallbackCode = normalizeCode(numericCode);
    const product = numericProductsByCode.get(numericCode)
      || (ambiguousCodes.has(fallbackCode) ? null : productsByCode.get(fallbackCode));
    if (!numericProductsByCode.has(numericCode) && ambiguousCodes.has(fallbackCode)) {
      const error = new Error(`El código numérico ${numericCode} corresponde a más de un código ERP. No se actualizaron las imágenes.`);
      error.statusCode = 400;
      throw error;
    }
    if (!product) {
      unmatched.push(image.filename);
      continue;
    }
    if (seenProductIds.has(product.id)) {
      const error = new Error(`Más de una imagen del ZIP coincide con el código ERP del producto ${product.code}.`);
      error.statusCode = 400;
      throw error;
    }
    seenProductIds.add(product.id);
    const extension = String(image.extension || '').toLowerCase();
    const content = image.content;
    if (!['png', 'jpg', 'webp'].includes(extension) || !Buffer.isBuffer(content) || !content.length) {
      const error = new Error(`La imagen «${image.filename || numericCode}» no tiene un formato válido.`);
      error.statusCode = 400;
      throw error;
    }
    const currentFile = mediaFile(product.image);
    if (currentFile && fs.readFileSync(currentFile.path).equals(content)) {
      unchanged += 1;
      continue;
    }
    replacements.push({ ...image, numericCode, product });
  }

  const savedMedia = [];
  try {
    for (const image of replacements) {
      const mime = image.extension === 'jpg' ? 'image/jpeg' : `image/${image.extension}`;
      const dataImage = `data:${mime};base64,${image.content.toString('base64')}`;
      const reference = saveMediaImage(dataImage, 'products');
      savedMedia.push({ ...image, reference });
    }

    database.exec('BEGIN IMMEDIATE');
    try {
      const updateImage = database.prepare('UPDATE productos SET imagen_url = ?, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ?');
      for (const image of savedMedia) {
        updateImage.run(image.reference, image.product.id);
        recordAuditEvent(actor, 'producto', image.product.id, 'modificado', ['image']);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    for (const image of savedMedia) deleteMediaImage(image.reference);
    throw error;
  }

  const cleanupFailures = [];
  for (const image of savedMedia) {
    try {
      deleteMediaImage(image.product.image);
    } catch (error) {
      console.error(`No se pudo eliminar la imagen anterior del producto ${image.product.id}:`, error.message);
      cleanupFailures.push(image.product.id);
    }
  }
  return {
    processed: images.length,
    updated: savedMedia.length,
    unchanged,
    unmatchedCount: unmatched.length,
    unmatched: unmatched.slice(0, 20),
    cleanupWarnings: cleanupFailures.length,
  };
}
function listProducts() { return database.prepare('SELECT p.id, p.nombre AS name, p.id_categoria AS categoryId, c.nombre AS category, c.id_categoria_padre AS parentCategoryId, cp.nombre AS parentCategory, p.descripcion AS description, p.imagen_url AS image, COALESCE(um.abreviatura, \'UND\') AS unit FROM productos p LEFT JOIN categorias_producto c ON c.id = p.id_categoria LEFT JOIN categorias_producto cp ON cp.id = c.id_categoria_padre LEFT JOIN unidades_medida um ON um.id = p.id_unidad_medida WHERE p.activo = 1 ORDER BY p.id').all().map((item) => ({ ...item, image: publicImageUrl(item.image) })); }
function listInactiveProducts() { return database.prepare("SELECT p.id, p.nombre AS name, p.id_categoria AS categoryId, c.nombre AS category, c.id_categoria_padre AS parentCategoryId, cp.nombre AS parentCategory, p.descripcion AS description, p.imagen_url AS image, COALESCE(um.abreviatura, 'UND') AS unit FROM productos p LEFT JOIN categorias_producto c ON c.id = p.id_categoria LEFT JOIN categorias_producto cp ON cp.id = c.id_categoria_padre LEFT JOIN unidades_medida um ON um.id = p.id_unidad_medida WHERE p.estado = 'inactivo' ORDER BY p.id DESC").all().map((item) => ({ ...item, image: publicImageUrl(item.image) })); }
// Registra un producto nuevo con su categoría e imagen.
function createProduct(data, actor) {
  const categoryId = Number(data.categoryId);
  if (!getCategory(categoryId)) throw new Error('Selecciona una categoría válida.');
  const unitId = data.unit ? getUnitByAbbreviation(data.unit) : getDefaultUnit();
  const image = parseDataImage(data.image) || isMediaReference(data.image) ? saveMediaImage(data.image, 'products') : (data.image || '📦');
  database.exec('BEGIN');
  let id;
  try {
    id = Number(database.prepare('INSERT INTO productos (nombre, descripcion, id_categoria, id_unidad_medida, imagen_url) VALUES (?, ?, ?, ?, ?)').run(data.name, data.description, categoryId, unitId, image).lastInsertRowid);
    recordAuditEvent(actor, 'producto', id, 'creado', ['name', 'description', 'categoryId', 'unit', 'image']);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return listProducts().find((product) => product.id === id);
}
function updateProduct(id, data, actor) {
  const categoryId = Number(data.categoryId);
  if (!getCategory(categoryId)) throw new Error('Selecciona una categoría válida.');
  const unitId = data.unit ? getUnitByAbbreviation(data.unit) : getDefaultUnit();
  const current = database.prepare('SELECT nombre AS name, descripcion AS description, id_categoria AS categoryId, id_unidad_medida AS unitId, imagen_url AS image FROM productos WHERE id = ? AND activo = 1').get(id);
  if (!current) return null;
  const image = parseDataImage(data.image) || isMediaReference(data.image) ? replaceMediaImage(current.image, data.image, 'products') : (data.image || '📦');
  const next = { name: data.name, description: data.description, categoryId, unitId, image };
  const fields = Object.keys(next).filter((field) => String(current[field] || '') !== String(next[field] || ''));
  database.exec('BEGIN');
  let result;
  try {
    result = database.prepare("UPDATE productos SET nombre = ?, descripcion = ?, id_categoria = ?, id_unidad_medida = ?, imagen_url = ?, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ? AND activo = 1").run(data.name, data.description, categoryId, unitId, image, id);
    if (result.changes && fields.length) recordAuditEvent(actor, 'producto', id, 'modificado', fields);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  if (image !== current.image && !isMediaReference(data.image)) deleteMediaImage(current.image);
  return result.changes ? listProducts().find((product) => product.id === Number(id)) : null;
}
function deleteProduct(id, actor) {
  database.exec('BEGIN');
  try {
    const result = database.prepare("UPDATE productos SET activo = 0, estado = 'inactivo', fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ? AND activo = 1").run(id);
    if (result.changes) recordAuditEvent(actor, 'producto', id, 'desactivado', ['active']);
    database.exec('COMMIT');
    return result.changes > 0;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
function reactivateProduct(id, actor) {
  const product = database.prepare("SELECT id, id_categoria AS categoryId FROM productos WHERE id = ? AND activo = 0 AND estado = 'inactivo'").get(id);
  if (!product) return null;
  if (!product.categoryId) throw new Error('El producto no tiene una categoría asociada; asígnale una antes de activarlo.');
  const category = database.prepare('SELECT activo FROM categorias_producto WHERE id = ?').get(product.categoryId);
  if (!category) throw new Error('El producto no tiene una categoría asociada; asígnale una antes de activarlo.');
  if (!category.activo) throw new Error('La categoría del producto está inactiva, debes activarla primero.');
  database.exec('BEGIN');
  try {
    const result = database.prepare("UPDATE productos SET activo = 1, estado = 'activo', fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ? AND activo = 0 AND estado = 'inactivo'").run(id);
    if (!result.changes) { database.exec('COMMIT'); return null; }
    recordAuditEvent(actor, 'producto', id, 'reactivado', ['active']);
    database.exec('COMMIT');
    return listProducts().find((item) => item.id === Number(id)) || null;
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}
const cvRoot = path.join(mediaRoot, 'cvs');
function cleanFileName(value) { return path.basename(String(value || 'cv.pdf')).replace(/[\\/:*?"<>|]/g, '_').slice(0, 150) || 'cv.pdf'; }
// Consulta las postulaciones laborales recibidas.
function listJobApplications() { return database.prepare('SELECT id, nombres AS firstName, apellidos AS lastName, tipo_documento AS documentType, dni, nombre_original_cv AS cvName, tamano_cv AS cvSize, fecha_creacion AS createdAt, fecha_actualizacion AS updatedAt FROM postulaciones_laborales ORDER BY id DESC').all(); }
// Guarda la postulación y el CV del candidato.
function createJobApplication(data) { if (database.prepare('SELECT id FROM postulaciones_laborales WHERE tipo_documento = ? AND dni = ?').get(data.documentType, data.dni)) throw new Error(`Ya existe una postulación registrada con este ${data.documentType}.`); const fileName = `cv-${crypto.randomUUID()}.pdf`; fs.mkdirSync(cvRoot, { recursive: true }); fs.writeFileSync(path.join(cvRoot, fileName), data.cvBuffer); const id = Number(database.prepare('INSERT INTO postulaciones_laborales (nombres, apellidos, tipo_documento, dni, archivo_cv, nombre_original_cv, tamano_cv) VALUES (?, ?, ?, ?, ?, ?, ?)').run(data.firstName.trim(), data.lastName.trim(), data.documentType, data.dni, fileName, cleanFileName(data.cvName), data.cvBuffer.length).lastInsertRowid); return listJobApplications().find((item) => item.id === id); }
function updateJobApplication(id, data) { if (database.prepare('SELECT id FROM postulaciones_laborales WHERE tipo_documento = ? AND dni = ? AND id <> ?').get(data.documentType, data.dni, id)) throw new Error(`Ya existe una postulación registrada con este ${data.documentType}.`); const result = database.prepare('UPDATE postulaciones_laborales SET nombres = ?, apellidos = ?, tipo_documento = ?, dni = ?, fecha_actualizacion = CURRENT_TIMESTAMP WHERE id = ?').run(data.firstName.trim(), data.lastName.trim(), data.documentType, data.dni, id); return result.changes ? listJobApplications().find((item) => item.id === Number(id)) : null; }
function deleteJobApplication(id) { const application = database.prepare('SELECT archivo_cv AS fileName FROM postulaciones_laborales WHERE id = ?').get(id); if (!application) return false; const result = database.prepare('DELETE FROM postulaciones_laborales WHERE id = ?').run(id); if (result.changes) fs.rmSync(path.join(cvRoot, application.fileName), { force: true }); return result.changes > 0; }
function getJobApplicationCv(id) { const application = database.prepare('SELECT archivo_cv AS fileName, nombre_original_cv AS originalName FROM postulaciones_laborales WHERE id = ?').get(id); if (!application || !/^cv-[a-f0-9-]+\.pdf$/.test(application.fileName)) return null; const filePath = path.join(cvRoot, application.fileName); return fs.existsSync(filePath) ? { path: filePath, name: cleanFileName(application.originalName) } : null; }
// Registra la cotización con los productos solicitados.
function createQuote(data) { const customerId = getOrCreateCustomer(data.name, data.email, data.phone); database.exec('BEGIN'); try { const id = Number(database.prepare('INSERT INTO cotizaciones (codigo, id_cliente, observaciones) VALUES (?, ?, ?)').run(nextCode('SOL', 'cotizaciones', 5), customerId, data.message || '').lastInsertRowid); replaceQuoteItems(id, data); database.exec('COMMIT'); return listQuotes().find((quote) => quote.id === id); } catch (error) { database.exec('ROLLBACK'); throw error; } }
function listQuotes() { return database.prepare("SELECT c.id, c.id_cliente AS clientId, c.codigo AS code, c.estado AS status, cl.nombre_contacto AS name, cl.correo AS email, cl.telefono AS phone, c.observaciones AS message, (SELECT p.codigo FROM pedidos p WHERE p.id_cotizacion = c.id LIMIT 1) AS orderCode, c.fecha_creacion AS createdAt FROM cotizaciones c JOIN clientes cl ON cl.id = c.id_cliente ORDER BY c.id DESC").all().map((quote) => { const items = listQuoteItems(quote.id); return { ...quote, items, product: items.map((item) => item.product).join(', ') }; }); }
// Convierte una cotización en pedido y conserva sus productos.
function createOrderFromQuote(quoteId, data) { const quote = database.prepare('SELECT id, codigo, id_cliente FROM cotizaciones WHERE id = ?').get(quoteId); if (!quote) throw new Error('Solicitud de Pedido no encontrada.'); const existing = database.prepare('SELECT codigo FROM pedidos WHERE id_cotizacion = ?').get(quoteId); if (existing) throw new Error(`Esta Solicitud de Pedido ya está asociada al pedido ${existing.codigo}.`); const items = normalizeItems(data); database.exec('BEGIN'); try { const orderId = Number(database.prepare("INSERT INTO pedidos (codigo, id_cliente, id_cotizacion, estado, fecha_estimada_entrega) VALUES (?, ?, ?, 'Pedido en curso', ?)").run(nextCode('PED', 'pedidos'), quote.id_cliente, quote.id, data.estimatedDeliveryDate).lastInsertRowid); const insert = database.prepare('INSERT INTO detalle_pedidos (id_pedido, id_producto, descripcion_producto, cantidad, precio_unitario, id_unidad_medida) VALUES (?, ?, ?, ?, ?, ?)'); items.forEach((item) => insert.run(orderId, item.product.id, item.product.nombre, item.quantity, item.price, item.unitId)); database.prepare("INSERT INTO historial_estados_pedido (id_pedido, estado, comentario) VALUES (?, 'Pedido en curso', 'Pedido creado desde cotización')").run(orderId); database.exec('COMMIT'); return getOrderById(orderId); } catch (error) { database.exec('ROLLBACK'); throw error; } }
function replaceOrderItems(orderId, data) { const items = normalizeItems(data); database.prepare('DELETE FROM detalle_pedidos WHERE id_pedido = ?').run(orderId); const insert = database.prepare('INSERT INTO detalle_pedidos (id_pedido, id_producto, descripcion_producto, cantidad, precio_unitario, id_unidad_medida) VALUES (?, ?, ?, ?, ?, ?)'); items.forEach((item) => insert.run(orderId, item.product.id, item.product.nombre, item.quantity, item.price, item.unitId)); }
function updateOrderItems(code, data) { const order = database.prepare('SELECT id FROM pedidos WHERE codigo = ?').get(code); if (!order) return null; database.exec('BEGIN'); try { replaceOrderItems(order.id, data); database.exec('COMMIT'); } catch (error) { database.exec('ROLLBACK'); throw error; } return getOrderById(order.id); }
function listOrders() { return database.prepare("SELECT p.id, p.id_cliente AS clientId, p.codigo AS code, cl.nombre_contacto AS customer, cl.correo AS customerEmail, cl.telefono AS customerPhone, p.estado AS status, p.fecha_creacion AS createdAt, p.fecha_estimada_entrega AS estimatedDeliveryDate, c.codigo AS quoteCode, p.fecha_creacion AS updatedAt FROM pedidos p JOIN clientes cl ON cl.id = p.id_cliente LEFT JOIN cotizaciones c ON c.id = p.id_cotizacion ORDER BY p.id DESC").all().map((order) => { const items = listOrderItems(order.id); return { ...order, items, product: items.map((item) => item.product).join(', ') }; }); }
function getOrderById(id) { return listOrders().find((order) => order.id === id); }
function getOrderByCode(code) { return listOrders().find((order) => order.code === code); }
// Actualiza el estado del pedido y su historial.
function updateOrderStatus(code, status) { const order = database.prepare('SELECT id FROM pedidos WHERE codigo = ?').get(code); if (!order) return null; database.prepare('UPDATE pedidos SET estado = ? WHERE id = ?').run(status, order.id); database.prepare('INSERT INTO historial_estados_pedido (id_pedido, estado) VALUES (?, ?)').run(order.id, status); return getOrderById(order.id); }
// Reúne los datos comerciales para el dashboard.
function getAnalyticsSnapshot() {
  const total = (statement) => Number(database.prepare(statement).get().total || 0);
  const distribution = (statement) => database.prepare(statement).all();
  return {
    totals: {
      clients: total('SELECT COUNT(*) AS total FROM clientes WHERE activo = 1'),
      products: total('SELECT COUNT(*) AS total FROM productos WHERE activo = 1'),
      quotes: total('SELECT COUNT(*) AS total FROM cotizaciones'),
      orders: total('SELECT COUNT(*) AS total FROM pedidos'),
    },
    productsByCategory: distribution("SELECT c.nombre AS label, COUNT(p.id) AS value FROM categorias_producto c LEFT JOIN productos p ON p.id_categoria = c.id AND p.activo = 1 WHERE c.activo = 1 GROUP BY c.id, c.nombre ORDER BY value DESC, label"),
    clientsByDepartment: distribution("SELECT COALESCE(NULLIF(departamento, ''), 'Sin registrar') AS label, COUNT(*) AS value FROM clientes WHERE activo = 1 GROUP BY COALESCE(NULLIF(departamento, ''), 'Sin registrar') ORDER BY value DESC, label"),
    quotesByStatus: distribution('SELECT estado AS label, COUNT(*) AS value FROM cotizaciones GROUP BY estado ORDER BY value DESC, label'),
    ordersByStatus: distribution('SELECT estado AS label, COUNT(*) AS value FROM pedidos GROUP BY estado ORDER BY value DESC, label'),
    quotesByProduct: distribution("SELECT dc.descripcion_producto AS label, COUNT(*) AS value FROM detalle_cotizaciones dc JOIN cotizaciones c ON c.id = dc.id_cotizacion GROUP BY dc.descripcion_producto ORDER BY value DESC, label LIMIT 8"),
    monthlyGrowth: distribution("SELECT strftime('%Y-%m', fecha_creacion) AS month, 'Solicitudes de Pedido' AS label, COUNT(*) AS value FROM cotizaciones WHERE fecha_creacion >= date('now', '-5 months', 'start of month') GROUP BY month UNION ALL SELECT strftime('%Y-%m', fecha_creacion) AS month, 'Pedidos' AS label, COUNT(*) AS value FROM pedidos WHERE fecha_creacion >= date('now', '-5 months', 'start of month') GROUP BY month ORDER BY month, label"),
  };
}

configureOrderUnits();
initializeData();
initializeTimeline();
removeDefaultBanners();
initializeAttentionPoints();
initializeEmailTemplates();
migrateLegacyImages();
module.exports = { listProducts, listCategories, listCatalogSummary, listCatalogProducts, getCategoryImage, getMediaFile: mediaFile, createCategory, updateCategory, deleteCategory, listUnits, createUnit, updateUnit, deleteUnit, getCompanySettings, getAboutSettings, getAboutSettingsAdmin, getAboutImage, updateAboutSettings, getPromotionalPopup, getPromotionalPopupAdmin, getPromotionalPopupImage, updatePromotionalPopup, deletePromotionalPopup, updateContactNumbers, updateSocialNetworks, updateExperienceKpis, updateEmailSignature, listEmailTemplates, getEmailTemplate, updateEmailTemplate, getKpis, listAdditionalKpis, createAdditionalKpi, deleteAdditionalKpi, listTimelineItems, createTimelineItem, updateTimelineItem, deleteTimelineItem, listPrivacyPolicySections, createPrivacyPolicySection, updatePrivacyPolicySection, deletePrivacyPolicySection, listBanners, getBannerImage, listBannersAdmin, createBanner, updateBanner, deleteBanner, listCommercialPartners, createCommercialPartner, updateCommercialPartner, deleteCommercialPartner, listAttentionPoints, createAttentionPoint, updateAttentionPoint, deleteAttentionPoint, createProduct, updateProduct, deleteProduct, listJobApplications, createJobApplication, updateJobApplication, deleteJobApplication, getJobApplicationCv, listClients, createClient, updateClient, deleteClient, createSalesUser, listSalesUsers, updateSalesUser, deleteSalesUser, authenticate, changeOwnPassword, getClientById, updateOwnClient, listQuotesByClient, updateOwnQuote, updateQuoteAdmin, listOrdersByClient, createQuote, listQuotes, createOrderFromQuote, updateOrderItems, listOrders, getAnalyticsSnapshot, listAuditEvents };
Object.assign(module.exports, { listInactiveProducts, reactivateProduct, listInactiveCategories, reactivateCategory, listInactiveClients, reactivateClient, listInactiveSalesUsers, reactivateSalesUser, syncErpProducts, getErpProductSyncStatus, listSyncedErpProducts, listErpProductsForExport, updateProductsFromErpWorkbook, importProductImagesByErpCode });
