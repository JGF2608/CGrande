const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const database = require('../base_de_datos/base_de_datos');
const { createErpProductsWorkbook } = require('./erp-products-export');
const { parseErpProductsWorkbook } = require('./erp-products-import');
const { parseProductImagesArchive } = require('./erp-product-images-import');
const email = require('./correo');
const { createErpProductService } = require('./api-erp-products');
const { createAnalyticsService } = require('./analytics/analytics-service');
const erpProducts = createErpProductService();
const analytics = createAnalyticsService({ getBusinessSnapshot: database.getAnalyticsSnapshot });
const erpSyncIntervalMs = 24 * 60 * 60 * 1000;
let erpSyncRunning = false;
let erpSyncTimer = null;

async function syncErpProductsFromSource() {
  if (erpSyncRunning) {
    const error = new Error('Ya hay una sincronización de productos ERP en curso.');
    error.statusCode = 409;
    throw error;
  }
  erpSyncRunning = true;
  try {
    const products = await erpProducts.listProducts();
    const productsToSync = products.slice(0, 10);
    return database.syncErpProducts(productsToSync, { completeSnapshot: productsToSync.length === products.length });
  } finally {
    erpSyncRunning = false;
  }
}

function scheduleAutomaticErpSync(delay = erpSyncIntervalMs) {
  if (erpSyncTimer) clearTimeout(erpSyncTimer);
  erpSyncTimer = setTimeout(async () => {
    try {
      const result = await syncErpProductsFromSource();
      console.info(`Sincronización automática ERP completada: ${result.total} productos, ${result.inserted} nuevos, ${result.updated} actualizados.`);
    } catch (error) {
      console.error('No se pudo completar la sincronización automática del ERP:', error.message);
    }
    scheduleAutomaticErpSync();
  }, Math.max(1000, delay));
  erpSyncTimer.unref();
}

const port = Number(process.env.PORT || 3000);
// Permite fijar la interfaz de escucha en producción para que Apache sirva la app desde localhost.
const host = process.env.HOST || '0.0.0.0';
const frontendPath = path.join(__dirname, '..', 'frontend');
const allowedStatuses = ['Pedido en curso', 'Pedido en camino', 'Pedido entregado', 'Cancelado'];
const sessions = new Map();
const sessionDurationMs = 8 * 60 * 60 * 1000;
const maximumJsonBodyBytes = 3 * 1024 * 1024;
const maximumErpProductsImportBytes = 10 * 1024 * 1024;
const maximumErpProductImagesImportBytes = 100 * 1024 * 1024;
const maximumRateLimitEntries = 10000;
const requestRateLimits = new Map();
const loginAttemptLimits = new Map();
const loginFailureLimitsByIp = new Map();
const loginFailureLimitsByAccount = new Map();

// Devuelve respuestas JSON con el código HTTP correspondiente.
function sendJson(response, status, data, headers = {}) { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); response.end(JSON.stringify(data)); }
// Entrega los archivos del frontend desde la carpeta pública.
function serveFile(response, fileName, contentType) { fs.readFile(path.join(frontendPath, fileName), (error, content) => { if (error) { response.writeHead(404); response.end('No encontrado'); return; } response.writeHead(200, { 'Content-Type': contentType }); response.end(content); }); }
function serveDataImage(response, image) { const match = String(image || '').match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/); if (!match) { response.writeHead(404); response.end('Imagen no encontrada'); return; } response.writeHead(200, { 'Content-Type': match[1], 'Cache-Control': 'public, max-age=86400' }); response.end(Buffer.from(match[2], 'base64')); }
function serveImage(response, image) { if (String(image || '').startsWith('data:image/')) return serveDataImage(response, image); const file = database.getMediaFile(image); if (!file) { response.writeHead(404); response.end('Imagen no encontrada'); return; } response.writeHead(200, { 'Content-Type': file.mime, 'Cache-Control': 'public, max-age=31536000, immutable' }); fs.createReadStream(file.path).on('error', () => { if (!response.headersSent) response.writeHead(404); response.end('Imagen no encontrada'); }).pipe(response); }
function requestError(message, statusCode = 400) { const error = new Error(message); error.statusCode = statusCode; return error; }
// Lee y limita el tamaño de los datos JSON enviados por el cliente.
function readBody(request) { return new Promise((resolve, reject) => { let body = '', size = 0, finished = false; request.on('data', (chunk) => { if (finished) return; size += chunk.length; if (size > maximumJsonBodyBytes) { finished = true; request.resume(); reject(requestError('La solicitud supera el tamaño máximo permitido.', 413)); return; } body += chunk; }); request.on('end', () => { if (finished) return; try { resolve(JSON.parse(body || '{}')); } catch { reject(requestError('Datos inválidos')); } }); request.on('error', reject); }); }
function readRawBody(request, maximumBytes, limitMessage = 'El archivo supera el tamaño máximo permitido.') { return new Promise((resolve, reject) => { const chunks = []; let size = 0, finished = false; request.on('data', (chunk) => { if (finished) return; size += chunk.length; if (size > maximumBytes) { finished = true; request.resume(); reject(requestError(limitMessage, 413)); return; } chunks.push(chunk); }); request.on('end', () => { if (!finished) resolve(Buffer.concat(chunks)); }); request.on('error', reject); }); }
// Extrae los datos y el PDF de una postulación laboral.
async function readJobApplication(request) { const type = String(request.headers['content-type'] || ''); const boundaryMatch = type.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i); const boundary = boundaryMatch?.[1] || boundaryMatch?.[2]; if (!boundary) throw new Error('No pudimos leer el formulario.'); const raw = await readRawBody(request, 5 * 1024 * 1024 + 64 * 1024, 'El archivo PDF supera el máximo permitido de 5 MB.'); const separator = Buffer.from(`--${boundary}`); const values = {}; let file = null; let offset = raw.indexOf(separator) + separator.length + 2; while (offset > separator.length + 1 && offset < raw.length) { const next = raw.indexOf(separator, offset); if (next < 0) break; const part = raw.subarray(offset, next - 2); const divider = part.indexOf(Buffer.from('\r\n\r\n')); if (divider >= 0) { const headers = part.subarray(0, divider).toString('utf8'); const content = part.subarray(divider + 4); const name = headers.match(/name="([^"]+)"/i)?.[1]; const filename = headers.match(/filename="([^"]*)"/i)?.[1]; if (name === 'cv') file = { name: filename || 'cv.pdf', type: headers.match(/Content-Type:\s*([^\r\n]+)/i)?.[1]?.trim().toLowerCase() || '', content }; else if (name) values[name] = content.toString('utf8').trim(); } offset = next + separator.length + 2; }
  return { ...values, cv: file };
}
// Comprueba los datos obligatorios del cliente antes de guardarlos.
function validateClient(client) {
  if (!client.name || !client.email) return 'Completa nombre y correo.';
  if (!/^\d{9}$/.test(String(client.phone || ''))) return 'El teléfono debe tener exactamente 9 dígitos.';
  if (!['DNI', 'RUC'].includes(client.documentType)) return 'Selecciona DNI o RUC.';
  const documentLength = client.documentType === 'DNI' ? 8 : 11;
  if (!new RegExp(`^\\d{${documentLength}}$`).test(String(client.documentNumber || ''))) return `El ${client.documentType} debe tener exactamente ${documentLength} dígitos.`;
  if (!client.department || !client.province) return 'Selecciona departamento y provincia.';
  if (!client.district || !client.address) return 'Completa distrito y dirección.';
  return null;
}
// Comprueba los datos de un usuario de ventas antes de registrarlo.
function validateSalesUser(user, requiresTemporaryPassword = true) {
  if (!user.name || !user.email) return 'Completa nombre y correo.';
  if (!/^\d{9}$/.test(String(user.phone || ''))) return 'El teléfono debe tener exactamente 9 dígitos.';
  if (!/^\d{8,11}$/.test(String(user.documentNumber || ''))) return 'El número de documento debe tener entre 8 y 11 dígitos.';
  if (requiresTemporaryPassword && (!user.temporaryPassword || user.temporaryPassword.length < 8)) return 'La contraseña temporal debe tener al menos 8 caracteres.';
  return null;
}
function validateQuoteContact(quote) {
  if (!quote.name || !quote.email) return 'Completa nombre y correo.';
  if (!/^\d{9}$/.test(String(quote.phone || ''))) return 'El teléfono de contacto debe tener exactamente 9 dígitos.';
  if (!Array.isArray(quote.items) && !quote.product) return 'Selecciona al menos un producto.';
  if (Array.isArray(quote.items) && !quote.items.length) return 'Selecciona al menos un producto.';
  return null;
}
function validateSocialNetworks(networks) {
  for (const value of [networks.facebookUrl, networks.instagramUrl, networks.linkedinUrl]) {
    if (!value) continue;
    try { const url = new URL(value); if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Protocol'); } catch { return 'Ingresa enlaces completos que comiencen con https://.'; }
  }
  return null;
}
function normalizeAttentionSchedule(value) { const match = String(value || '').trim().toLowerCase().match(/^([1-9]|1[0-2])\s?(am|pm)\s+a\s+([1-9]|1[0-2])\s?(am|pm)$/); return match ? `${Number(match[1])}${match[2]} a ${Number(match[3])}${match[4]}` : null; }
// Comprueba el nombre completo y la abreviatura antes de guardar una unidad.
function validateUnit(unit) { const name = String(unit.name || '').trim(), abbreviation = String(unit.abbreviation || '').trim(); if (!name || !abbreviation) return 'Completa el nombre y la abreviatura de la unidad.'; if (name.length > 60) return 'El nombre de la unidad no puede superar los 60 caracteres.'; if (!/^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9.%-]{1,12}$/.test(abbreviation)) return 'La abreviatura debe tener hasta 12 caracteres, sin espacios.'; return null; }
function isImageValue(value) { return /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(String(value || '')) || /^\/media\/(?:banners|partners|categories|products|timeline|about|popups)\/[a-f0-9-]+\.(?:png|jpg|webp)$/.test(String(value || '')); }
function validateAboutSettings(settings) { const description = String(settings.description || '').trim(), purpose = String(settings.purpose || '').trim(), mission = String(settings.mission || '').trim(), vision = String(settings.vision || '').trim(), image = String(settings.image || ''); if (!description) return 'Ingresa el texto descriptivo de Sobre nosotros.'; if (!purpose || !mission || !vision) return 'Completa el propósito, la misión y la visión.'; if (description.length > 2000) return 'El texto descriptivo no puede superar los 2000 caracteres.'; if ([purpose, mission, vision].some((value) => value.length > 1000)) return 'El propósito, la misión y la visión no pueden superar los 1000 caracteres cada uno.'; if (image && !isImageValue(image)) return 'Carga una imagen PNG, JPG o WebP válida.'; return null; }
function normalizePrivacyPolicySection(section) { const title = String(section.title || '').trim(), content = String(section.content || '').trim(); if (!title || !content) return { error: 'Completa el título y el contenido de la sección.' }; if (title.length > 180) return { error: 'El título no puede superar los 180 caracteres.' }; if (content.length > 20000) return { error: 'El contenido no puede superar los 20 000 caracteres.' }; return { title, content }; }
function validateJobApplicationDetails(data) { const documentType = String(data.documentType || ''); const length = documentType === 'DNI' ? 8 : documentType === 'CE' ? 9 : 0; if (!length || !new RegExp(`^\\d{${length}}$`).test(String(data.dni || ''))) return documentType === 'CE' ? 'Ingresa un Carnet de Extranjería válido de 9 dígitos.' : 'Ingresa un DNI válido de 8 dígitos.'; if (!String(data.firstName || '').trim() || !String(data.lastName || '').trim()) return 'Completa nombres y apellidos.'; return null; }
// Valida los datos y el archivo adjunto de una postulación.
function validateJobApplication(data) { const error = validateJobApplicationDetails(data); if (error) return error; if (!data.cv || !/\.pdf$/i.test(data.cv.name) || data.cv.type !== 'application/pdf' || !data.cv.content.subarray(0, 5).equals(Buffer.from('%PDF-'))) return 'Adjunta un CV válido en formato PDF.'; return null; }
// Identifica al usuario a partir de su cookie de sesión.
function getSession(request) { const token = (request.headers.cookie || '').split(';').map((item) => item.trim()).find((item) => item.startsWith('mvp_session='))?.split('=')[1]; const record = token ? sessions.get(token) : null; if (!record) return null; if (record.expiresAt < Date.now()) { sessions.delete(token); return null; } return record.user; }
// Restringe la ruta según el rol del usuario autenticado.
function requireRole(request, response, role) { const session = getSession(request); if (!session || (role && session.role !== role)) { sendJson(response, 401, { message: 'Acceso no autorizado.' }); return null; } return session; }
function requireRoles(request, response, roles) { const session = getSession(request); if (!session || !roles.includes(session.role)) { sendJson(response, 401, { message: 'Acceso no autorizado.' }); return null; } return session; }
function revokeClientSessions(clientId) { for (const [token, record] of sessions) if (record.user.role === 'cliente' && record.user.clientId === clientId) sessions.delete(token); }
function revokeSalesUserSessions(userId) { for (const [token, record] of sessions) if (record.user.role === 'ventas' && record.user.id === userId) sessions.delete(token); }
function isLoopbackAddress(address) { return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'; }
function getClientIp(request) { const remoteAddress = request.socket.remoteAddress || 'unknown'; if (!isLoopbackAddress(remoteAddress)) return remoteAddress; return String(request.headers['x-forwarded-for'] || '').split(',')[0].trim() || remoteAddress; }
function pruneRateLimitStore(store, now = Date.now()) { for (const [key, value] of store) if (value.resetAt <= now) store.delete(key); }
// Limita la cantidad de solicitudes durante un intervalo.
function consumeRateLimit(store, key, limit, windowMs) { const now = Date.now(); let record = store.get(key); if (!record || record.resetAt <= now) { if (store.size >= maximumRateLimitEntries) pruneRateLimitStore(store, now); if (store.size >= maximumRateLimitEntries) return { allowed: false, retryAfterSeconds: Math.ceil(windowMs / 1000) }; record = { count: 0, resetAt: now + windowMs }; store.set(key, record); } if (record.count >= limit) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((record.resetAt - now) / 1000)) }; record.count += 1; return { allowed: true, retryAfterSeconds: 0 }; }
function getRateLimitBlock(store, key, limit) { const record = store.get(key); if (!record) return null; if (record.resetAt <= Date.now()) { store.delete(key); return null; } return record.count >= limit ? { retryAfterSeconds: Math.max(1, Math.ceil((record.resetAt - Date.now()) / 1000)) } : null; }
function registerLoginFailure(store, key, windowMs) { const now = Date.now(); const record = store.get(key); if (!record || record.resetAt <= now) { store.set(key, { count: 1, resetAt: now + windowMs }); return; } record.count += 1; }
function sendRateLimitResponse(response, retryAfterSeconds, message) { return sendJson(response, 429, { message }, { 'Retry-After': String(retryAfterSeconds) }); }
setInterval(() => { pruneRateLimitStore(requestRateLimits); pruneRateLimitStore(loginAttemptLimits); pruneRateLimitStore(loginFailureLimitsByIp); pruneRateLimitStore(loginFailureLimitsByAccount); }, 5 * 60 * 1000).unref();

// Recibe las solicitudes HTTP y dirige cada ruta a su operación.
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host}`);
  try {
    const clientIp = getClientIp(request);
    const requestRateLimit = consumeRateLimit(requestRateLimits, clientIp, 240, 60 * 1000);
    if (!requestRateLimit.allowed) return sendRateLimitResponse(response, requestRateLimit.retryAfterSeconds, 'Demasiadas solicitudes. Intenta nuevamente en un minuto.');
    // Valida el acceso y controla los intentos fallidos antes de crear la sesión.
    if (request.method === 'POST' && url.pathname === '/api/auth/login') {
      const credentials = await readBody(request);
      const accountKey = String(credentials.email || '').trim().toLowerCase() || 'sin-correo';
      const loginAttemptLimit = consumeRateLimit(loginAttemptLimits, clientIp, 30, 15 * 60 * 1000);
      const ipFailureBlock = getRateLimitBlock(loginFailureLimitsByIp, clientIp, 10);
      const accountFailureBlock = getRateLimitBlock(loginFailureLimitsByAccount, accountKey, 5);
      if (!loginAttemptLimit.allowed || ipFailureBlock || accountFailureBlock) return sendRateLimitResponse(response, loginAttemptLimit.retryAfterSeconds || ipFailureBlock?.retryAfterSeconds || accountFailureBlock?.retryAfterSeconds || 60, 'Demasiados intentos de inicio de sesión. Espera unos minutos antes de volver a intentarlo.');
      const user = database.authenticate(credentials.email, credentials.password);
      if (!user) { registerLoginFailure(loginFailureLimitsByIp, clientIp, 15 * 60 * 1000); registerLoginFailure(loginFailureLimitsByAccount, accountKey, 15 * 60 * 1000); return sendJson(response, 401, { message: 'Correo o contraseña incorrectos.' }); }
      loginFailureLimitsByIp.delete(clientIp); loginFailureLimitsByAccount.delete(accountKey);
      const token = crypto.randomUUID(); sessions.set(token, { user, expiresAt: Date.now() + sessionDurationMs }); response.setHeader('Set-Cookie', `mvp_session=${token}; HttpOnly; SameSite=Lax; Max-Age=28800; Path=/`); return sendJson(response, 200, { user });
    }
    if (request.method === 'POST' && url.pathname === '/api/auth/logout') { const token = (request.headers.cookie || '').split(';').map((item) => item.trim()).find((item) => item.startsWith('mvp_session='))?.split('=')[1]; if (token) sessions.delete(token); response.setHeader('Set-Cookie', 'mvp_session=; Max-Age=0; Path=/'); return sendJson(response, 200, { message: 'Sesión cerrada.' }); }
    if (request.method === 'GET' && url.pathname === '/api/auth/me') { const session = getSession(request); return session ? sendJson(response, 200, { user: session }) : sendJson(response, 401, { message: 'Sin sesión.' }); }
    // Registra eventos de navegación y entrega las métricas del dashboard.
    if (request.method === 'GET' && url.pathname === '/api/analytics/config') return sendJson(response, 200, { enabled: analytics.enabled() });
    if (request.method === 'POST' && url.pathname === '/api/analytics/events') { const event = await readBody(request); analytics.recordEvent(event); return sendJson(response, 202, { accepted: analytics.enabled() }); }
    if (request.method === 'GET' && url.pathname === '/api/analytics/dashboard') { if (!requireRole(request, response, 'administracion')) return; const dashboard = analytics.getDashboard(); return dashboard ? sendJson(response, 200, dashboard) : sendJson(response, 403, { message: 'El módulo de analítica está desactivado.' }); }
    // Permite al cliente consultar y actualizar sus datos, cotizaciones y pedidos.
    if (request.method === 'GET' && url.pathname === '/api/my/client') { const session = requireRole(request, response, 'cliente'); return session && sendJson(response, 200, database.getClientById(session.clientId)); }
    if (request.method === 'PATCH' && url.pathname === '/api/my/client') { const session = requireRole(request, response, 'cliente'); if (!session) return; const client = await readBody(request); const error = validateClient(client); if (error) return sendJson(response, 400, { message: error }); return sendJson(response, 200, database.updateOwnClient(session.clientId, client, session)); }
    if (request.method === 'POST' && url.pathname === '/api/my/password') { const session = requireRoles(request, response, ['cliente', 'ventas']); if (!session) return; const credentials = await readBody(request); if (!credentials.password || credentials.password.length < 8) return sendJson(response, 400, { message: 'La nueva contraseña debe tener al menos 8 caracteres.' }); if (!database.changeOwnPassword(session.id, session.role, credentials.password, session)) return sendJson(response, 400, { message: 'No pudimos cambiar la contraseña.' }); session.mustChangePassword = false; return sendJson(response, 200, { message: 'Contraseña actualizada.' }); }
    if (request.method === 'GET' && url.pathname === '/api/my/quotes') { const session = requireRole(request, response, 'cliente'); return session && sendJson(response, 200, database.listQuotesByClient(session.clientId)); }
    if (request.method === 'POST' && url.pathname === '/api/my/quotes') { const session = requireRole(request, response, 'cliente'); if (!session) return; const client = database.getClientById(session.clientId); const quote = await readBody(request); const quoteData = { ...quote, name: client.name, email: client.email, phone: client.phone, message: quote.message || '' }; const error = validateQuoteContact(quoteData); if (error) return sendJson(response, 400, { message: error }); const createdQuote = database.createQuote(quoteData); email.notifyNewQuote(createdQuote); return sendJson(response, 201, { message: 'Solicitud de Pedido enviada.' }); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/my/quotes/')) { const session = requireRole(request, response, 'cliente'); if (!session) return; const quote = database.updateOwnQuote(Number(url.pathname.split('/').pop()), session.clientId, await readBody(request)); return quote ? sendJson(response, 200, quote) : sendJson(response, 400, { message: 'Solo se pueden editar solicitudes de pedido pendientes.' }); }
    if (request.method === 'GET' && url.pathname === '/api/my/orders') { const session = requireRole(request, response, 'cliente'); return session && sendJson(response, 200, database.listOrdersByClient(session.clientId)); }
    // Esta ruta de prueba exige administración y mantiene separada la consulta al ERP del catálogo público local.
    if (request.method === 'GET' && url.pathname === '/api/erp/products') {
      if (!requireRole(request, response, 'administracion')) return;
      try {
        return sendJson(response, 200, await erpProducts.listProducts());
      } catch (error) {
        // Registra el detalle solo en el servidor; no expone errores internos ni datos de conexión al cliente.
        console.error('No se pudieron consultar los productos del ERP:', error.message);
        return sendJson(response, error.statusCode || 503, {
          message: error.code === 'ERP_CONFIGURATION'
            ? error.message
            : 'No fue posible consultar los productos del ERP.',
        });
      }
    }
    if (request.method === 'GET' && url.pathname === '/api/admin/erp-products') {
      if (!requireRole(request, response, 'administracion')) return;
      return sendJson(response, 200, { status: database.getErpProductSyncStatus() });
    }
    if (request.method === 'GET' && url.pathname === '/api/admin/erp-products/export') {
      if (!requireRole(request, response, 'administracion')) return;
      let erpSourceProducts;
      try {
        erpSourceProducts = await erpProducts.listProducts();
      } catch (error) {
        console.error('No se pudieron consultar los productos ERP para exportar:', error.message);
        return sendJson(response, error.statusCode || 503, {
          message: error.code === 'ERP_CONFIGURATION' ? error.message : 'No fue posible consultar el ERP para exportar los productos.',
        });
      }
      const products = database.listErpProductsForExport(erpSourceProducts);
      let workbook;
      try {
        workbook = await createErpProductsWorkbook(products, {
          categories: database.listCategories().map((category) => category.name),
          units: database.listUnits().map((unit) => unit.name),
        });
      } catch (error) {
        console.error('No se pudo generar el archivo Excel de productos:', error.message);
        return sendJson(response, 500, { message: 'No se pudo generar el archivo Excel de productos.' });
      }
      response.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': 'attachment; filename="productos-erp.xlsx"',
        'Cache-Control': 'no-store',
        'X-Exported-Products': String(products.length),
      });
      return response.end(workbook);
    }
    if (request.method === 'POST' && url.pathname === '/api/admin/erp-products/import') {
      const actor = requireRole(request, response, 'administracion');
      if (!actor) return;
      const contentType = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
        return sendJson(response, 415, { message: 'Carga un archivo Excel .xlsx exportado desde esta sección.' });
      }
      try {
        const workbook = await readRawBody(
          request,
          maximumErpProductsImportBytes,
          'El archivo Excel supera el máximo permitido de 10 MB.',
        );
        const updates = await parseErpProductsWorkbook(workbook);
        const result = database.updateProductsFromErpWorkbook(updates, actor);
        return sendJson(response, 200, result);
      } catch (error) {
        if (error.statusCode === 400 || error.statusCode === 413) {
          return sendJson(response, error.statusCode, { message: error.message });
        }
        console.error('No se pudo actualizar el catálogo desde Excel:', error.message);
        return sendJson(response, 500, { message: 'No se pudo actualizar el catálogo desde Excel.' });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/admin/erp-products/import-images') {
      const actor = requireRole(request, response, 'administracion');
      if (!actor) return;
      const contentType = String(request.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (!['application/zip', 'application/x-zip-compressed'].includes(contentType)) {
        return sendJson(response, 415, { message: 'Carga un archivo ZIP de imágenes.' });
      }
      try {
        const archive = await readRawBody(
          request,
          maximumErpProductImagesImportBytes,
          'El archivo ZIP supera el máximo permitido de 100 MB.',
        );
        const images = await parseProductImagesArchive(archive);
        const result = database.importProductImagesByErpCode(images, actor);
        return sendJson(response, 200, result);
      } catch (error) {
        if (error.statusCode === 400 || error.statusCode === 413) {
          return sendJson(response, error.statusCode, { message: error.message });
        }
        console.error('No se pudieron importar las imágenes del catálogo:', error.message);
        return sendJson(response, 500, { message: 'No se pudieron importar las imágenes del catálogo.' });
      }
    }
    if (request.method === 'POST' && url.pathname === '/api/admin/erp-products/sync') {
      if (!requireRole(request, response, 'administracion')) return;
      try {
        const result = await syncErpProductsFromSource();
        scheduleAutomaticErpSync();
        return sendJson(response, 200, result);
      } catch (error) {
        console.error('No se pudieron sincronizar los productos del ERP:', error.message);
        const message = error.code === 'ERP_CONFIGURATION' || error.code === 'ERP_EMPTY_PRODUCTS' || error.statusCode === 409
          ? error.message
          : 'No fue posible sincronizar los productos del ERP.';
        return sendJson(response, error.statusCode || 503, { message });
      }
    }
    // Entrega el catálogo público y las imágenes guardadas.
    if (request.method === 'GET' && url.pathname === '/api/products') return sendJson(response, 200, database.listProducts());
    if (request.method === 'GET' && url.pathname === '/api/categories') return sendJson(response, 200, database.listCategories());
    if (request.method === 'GET' && url.pathname === '/api/catalog') return sendJson(response, 200, database.listCatalogSummary());
    if (request.method === 'GET' && /^\/api\/catalog\/categories\/\d+\/products$/.test(url.pathname)) return sendJson(response, 200, database.listCatalogProducts(Number(url.pathname.split('/')[4])));
    if (request.method === 'GET' && /^\/api\/catalog\/categories\/\d+\/image$/.test(url.pathname)) return serveImage(response, database.getCategoryImage(Number(url.pathname.split('/')[4])));
    if (request.method === 'GET' && url.pathname.startsWith('/media/')) return serveImage(response, url.pathname.slice(1));
    if (request.method === 'GET' && url.pathname === '/api/company-settings') return sendJson(response, 200, database.getCompanySettings());
    if (request.method === 'GET' && url.pathname === '/api/promotional-popup') return sendJson(response, 200, database.getPromotionalPopup());
    if (request.method === 'GET' && url.pathname === '/api/promotional-popup/image') return serveImage(response, database.getPromotionalPopupImage());
    // Restringe los cambios de publicidad emergente al administrador.
    if (request.method === 'GET' && url.pathname === '/api/admin/promotional-popup') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.getPromotionalPopupAdmin()); }
    if (request.method === 'PATCH' && url.pathname === '/api/admin/promotional-popup') { if (!requireRole(request, response, 'administracion')) return; const popup = await readBody(request); if (!isImageValue(popup.image)) return sendJson(response, 400, { message: 'Carga una imagen PNG, JPG o WebP válida para la publicidad.' }); return sendJson(response, 200, database.updatePromotionalPopup(popup.image)); }
    if (request.method === 'DELETE' && url.pathname === '/api/admin/promotional-popup') { if (!requireRole(request, response, 'administracion')) return; return database.deletePromotionalPopup() ? sendJson(response, 200, { message: 'Publicidad emergente desactivada.' }) : sendJson(response, 404, { message: 'No hay una publicidad emergente configurada.' }); }
    // Recibe las postulaciones y limita el acceso a sus datos y CV.
    if (request.method === 'POST' && url.pathname === '/api/job-applications') { const application = await readJobApplication(request); const error = validateJobApplication(application); if (error) return sendJson(response, 400, { message: error }); database.createJobApplication({ firstName: application.firstName, lastName: application.lastName, documentType: application.documentType, dni: application.dni, cvName: application.cv.name, cvBuffer: application.cv.content }); return sendJson(response, 201, { message: 'Tu postulación fue enviada correctamente.' }); }
    if (request.method === 'GET' && url.pathname === '/api/admin/job-applications') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listJobApplications()); }
    if (request.method === 'GET' && /^\/api\/admin\/job-applications\/\d+\/cv$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; const cv = database.getJobApplicationCv(Number(url.pathname.split('/')[4])); if (!cv) return sendJson(response, 404, { message: 'CV no encontrado.' }); response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${encodeURIComponent(cv.name)}"; filename*=UTF-8''${encodeURIComponent(cv.name)}`, 'Cache-Control': 'private, no-store' }); return fs.createReadStream(cv.path).pipe(response); }
    if (request.method === 'PATCH' && /^\/api\/admin\/job-applications\/\d+$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; const application = await readBody(request); const error = validateJobApplicationDetails(application); if (error) return sendJson(response, 400, { message: error }); const updated = database.updateJobApplication(Number(url.pathname.split('/').pop()), application); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Postulación no encontrada.' }); }
    if (request.method === 'DELETE' && /^\/api\/admin\/job-applications\/\d+$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; return database.deleteJobApplication(Number(url.pathname.split('/').pop())) ? sendJson(response, 200, { message: 'Postulación eliminada.' }) : sendJson(response, 404, { message: 'Postulación no encontrada.' }); }
    // Entrega y actualiza el contenido de Sobre nosotros.
    if (request.method === 'GET' && url.pathname === '/api/about') return sendJson(response, 200, database.getAboutSettings());
    if (request.method === 'GET' && url.pathname === '/api/about/image') return serveImage(response, database.getAboutImage());
    if (request.method === 'GET' && url.pathname === '/api/admin/about') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.getAboutSettingsAdmin()); }
    if (request.method === 'PATCH' && url.pathname === '/api/admin/about') { if (!requireRole(request, response, 'administracion')) return; const settings = await readBody(request); const error = validateAboutSettings(settings); if (error) return sendJson(response, 400, { message: error }); return sendJson(response, 200, database.updateAboutSettings({ description: String(settings.description).trim(), purpose: String(settings.purpose).trim(), mission: String(settings.mission).trim(), vision: String(settings.vision).trim(), image: String(settings.image || '') })); }
    // Publica y administra las secciones de la política de privacidad.
    if (request.method === 'GET' && url.pathname === '/api/privacy-policy') return sendJson(response, 200, database.listPrivacyPolicySections());
    if (request.method === 'POST' && url.pathname === '/api/privacy-policy') { if (!requireRole(request, response, 'administracion')) return; const section = normalizePrivacyPolicySection(await readBody(request)); if (section.error) return sendJson(response, 400, { message: section.error }); return sendJson(response, 201, database.createPrivacyPolicySection(section)); }
    if (request.method === 'PATCH' && /^\/api\/privacy-policy\/\d+$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; const section = normalizePrivacyPolicySection(await readBody(request)); if (section.error) return sendJson(response, 400, { message: section.error }); const updated = database.updatePrivacyPolicySection(Number(url.pathname.split('/').pop()), section); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Sección no encontrada.' }); }
    if (request.method === 'DELETE' && /^\/api\/privacy-policy\/\d+$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; return database.deletePrivacyPolicySection(Number(url.pathname.split('/').pop())) ? sendJson(response, 200, { message: 'Sección eliminada.' }) : sendJson(response, 404, { message: 'Sección no encontrada.' }); }
    // Gestiona la configuración, plantillas y pruebas de correo.
    if (request.method === 'GET' && url.pathname === '/api/email/test-status') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, email.getEmailConfigurationStatus()); }
    if (request.method === 'PATCH' && url.pathname === '/api/email/configuration') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, email.saveEmailConfiguration(await readBody(request))); }
    if (request.method === 'POST' && url.pathname === '/api/email/send-test') { if (!requireRole(request, response, 'administracion')) return; await email.sendTestEmail(); return sendJson(response, 200, { message: 'Correo de prueba enviado. Revisa tu bandeja de entrada y la carpeta de spam.' }); }
    if (request.method === 'GET' && url.pathname === '/api/email/templates') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, email.getEmailTemplates()); }
    if (request.method === 'PATCH' && url.pathname === '/api/email/templates/signature') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, { signature: email.saveEmailSignature((await readBody(request)).signature) }); }
    if (request.method === 'PATCH' && /^\/api\/email\/templates\/[a-z_]+$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; const type = url.pathname.split('/').pop(); return sendJson(response, 200, email.saveEmailTemplate(type, await readBody(request))); }
    if (request.method === 'POST' && /^\/api\/email\/templates\/[a-z_]+\/send-test$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; const type = url.pathname.split('/')[4]; await email.sendTemplateTest(type); return sendJson(response, 200, { message: 'Prueba enviada con la plantilla seleccionada. Revisa la bandeja de entrada y spam.' }); }
    if (request.method === 'PATCH' && url.pathname === '/api/company-settings') { if (!requireRole(request, response, 'administracion')) return; const settings = await readBody(request); const whatsAppNumber = String(settings.whatsappNumber || '').replace(/\D/g, ''); const contactPhone = String(settings.contactPhone || '').trim(); const contactEmail = String(settings.contactEmail || '').trim().toLowerCase(); const contactDigits = contactPhone.replace(/\D/g, ''); if (whatsAppNumber && !/^\d{8,15}$/.test(whatsAppNumber)) return sendJson(response, 400, { message: 'Ingresa un número de WhatsApp válido, con código de país.' }); if (contactPhone && (!/^[0-9+()\-\s]+$/.test(contactPhone) || contactDigits.length < 7 || contactDigits.length > 15)) return sendJson(response, 400, { message: 'Ingresa un teléfono de contacto válido.' }); if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) return sendJson(response, 400, { message: 'Ingresa un correo de contacto válido.' }); return sendJson(response, 200, database.updateContactNumbers(whatsAppNumber, contactPhone, contactEmail)); }
    if (request.method === 'PATCH' && url.pathname === '/api/company-settings/social-networks') { if (!requireRole(request, response, 'administracion')) return; const networks = await readBody(request); const error = validateSocialNetworks(networks); if (error) return sendJson(response, 400, { message: error }); return sendJson(response, 200, database.updateSocialNetworks(networks)); }
    if (request.method === 'GET' && url.pathname === '/api/kpis') return sendJson(response, 200, database.getKpis());
    // Consulta y administra los puntos de recojo del mapa.
    if (request.method === 'GET' && url.pathname === '/api/attention-points') return sendJson(response, 200, database.listAttentionPoints());
    if (request.method === 'GET' && url.pathname === '/api/maps/config') return sendJson(response, 200, { apiKey: process.env.GOOGLE_MAPS_API_KEY || '' });
    if (request.method === 'POST' && url.pathname === '/api/attention-points') { if (!requireRole(request, response, 'administracion')) return; const point = await readBody(request), schedule = normalizeAttentionSchedule(point.schedule); if (!point.name || !point.address) return sendJson(response, 400, { message: 'Completa el nombre y la dirección.' }); if (!schedule) return sendJson(response, 400, { message: 'Ingresa el horario en formato de 12 horas, por ejemplo: 7am a 6pm.' }); return sendJson(response, 201, database.createAttentionPoint({ ...point, schedule })); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/attention-points/')) { if (!requireRole(request, response, 'administracion')) return; const point = await readBody(request), schedule = normalizeAttentionSchedule(point.schedule); if (!point.name || !point.address) return sendJson(response, 400, { message: 'Completa el nombre y la dirección.' }); if (!schedule) return sendJson(response, 400, { message: 'Ingresa el horario en formato de 12 horas, por ejemplo: 7am a 6pm.' }); const updated = database.updateAttentionPoint(Number(url.pathname.split('/').pop()), { ...point, schedule }); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Punto de atención no encontrado.' }); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/attention-points/')) { if (!requireRole(request, response, 'administracion')) return; return database.deleteAttentionPoint(Number(url.pathname.split('/').pop())) ? sendJson(response, 200, { message: 'Punto eliminado.' }) : sendJson(response, 404, { message: 'Punto de atención no encontrado.' }); }
    // Consulta y administra las imágenes de los banners.
    if (request.method === 'GET' && url.pathname === '/api/banners') return sendJson(response, 200, database.listBanners());
    if (request.method === 'GET' && /^\/api\/banners\/\d+\/image$/.test(url.pathname)) return serveImage(response, database.getBannerImage(Number(url.pathname.split('/')[3])));
    if (request.method === 'GET' && url.pathname === '/api/admin/banners') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listBannersAdmin()); }
    if (request.method === 'POST' && url.pathname === '/api/banners') { if (!requireRole(request, response, 'administracion')) return; const banner = await readBody(request); if (!isImageValue(banner.image)) return sendJson(response, 400, { message: 'Carga una imagen válida para el banner.' }); database.createBanner(banner); return sendJson(response, 201, { message: 'Imagen agregada.' }); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/banners/')) { if (!requireRole(request, response, 'administracion')) return; const banner = await readBody(request); if (!isImageValue(banner.image)) return sendJson(response, 400, { message: 'Carga una imagen válida para el banner.' }); const updated = database.updateBanner(Number(url.pathname.split('/').pop()), banner); return updated ? sendJson(response, 200, { message: 'Imagen actualizada.' }) : sendJson(response, 404, { message: 'Banner no encontrado.' }); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/banners/')) { if (!requireRole(request, response, 'administracion')) return; return database.deleteBanner(Number(url.pathname.split('/').pop())) ? sendJson(response, 200, { message: 'Banner eliminado.' }) : sendJson(response, 404, { message: 'Banner no encontrado.' }); }
    // Consulta y administra los socios comerciales.
    if (request.method === 'GET' && url.pathname === '/api/commercial-partners') return sendJson(response, 200, database.listCommercialPartners());
    if (request.method === 'POST' && url.pathname === '/api/commercial-partners') { if (!requireRole(request, response, 'administracion')) return; const partner = await readBody(request); if (!partner.name || !isImageValue(partner.image)) return sendJson(response, 400, { message: 'Completa el nombre y carga un logo válido.' }); return sendJson(response, 201, database.createCommercialPartner(partner)); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/commercial-partners/')) { if (!requireRole(request, response, 'administracion')) return; const partner = await readBody(request); if (!partner.name || !isImageValue(partner.image)) return sendJson(response, 400, { message: 'Completa el nombre y carga un logo válido.' }); const updated = database.updateCommercialPartner(Number(url.pathname.split('/').pop()), partner); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Socio no encontrado.' }); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/commercial-partners/')) { if (!requireRole(request, response, 'administracion')) return; return database.deleteCommercialPartner(Number(url.pathname.split('/').pop())) ? sendJson(response, 200, { message: 'Socio eliminado.' }) : sendJson(response, 404, { message: 'Socio no encontrado.' }); }
    // Consulta y administra los hitos de la historia.
    if (request.method === 'GET' && url.pathname === '/api/timeline') return sendJson(response, 200, database.listTimelineItems());
    if (request.method === 'POST' && url.pathname === '/api/timeline') { if (!requireRole(request, response, 'administracion')) return; const item = await readBody(request); if (!/^\d{4}$/.test(String(item.year || '')) || !item.title || !item.text) return sendJson(response, 400, { message: 'Completa año, título y descripción.' }); return sendJson(response, 201, database.createTimelineItem(item)); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/timeline/')) { if (!requireRole(request, response, 'administracion')) return; const item = await readBody(request); if (!/^\d{4}$/.test(String(item.year || '')) || !item.title || !item.text) return sendJson(response, 400, { message: 'Completa año, título y descripción.' }); const updated = database.updateTimelineItem(Number(url.pathname.split('/').pop()), item); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Hito no encontrado.' }); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/timeline/')) { if (!requireRole(request, response, 'administracion')) return; return database.deleteTimelineItem(Number(url.pathname.split('/').pop())) ? sendJson(response, 200, { message: 'Hito eliminado.' }) : sendJson(response, 404, { message: 'Hito no encontrado.' }); }
    if (request.method === 'PATCH' && url.pathname === '/api/company-settings/experience-kpis') { if (!requireRole(request, response, 'administracion')) return; const settings = await readBody(request); const fields = ['experienceValue', 'experienceDescription', 'productsValue', 'productsDescription', 'clientsValue', 'clientsDescription']; if (fields.some((field) => !String(settings[field] || '').trim() || String(settings[field]).length > 120)) return sendJson(response, 400, { message: 'Completa el valor y la descripción de cada indicador (máximo 120 caracteres).' }); return sendJson(response, 200, database.updateExperienceKpis(settings)); }
    if (request.method === 'GET' && url.pathname === '/api/additional-kpis') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listAdditionalKpis()); }
    if (request.method === 'POST' && url.pathname === '/api/additional-kpis') { if (!requireRole(request, response, 'administracion')) return; const kpi = await readBody(request); if (!kpi.title || !kpi.value) return sendJson(response, 400, { message: 'Completa título y valor del indicador.' }); return sendJson(response, 201, database.createAdditionalKpi(kpi)); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/additional-kpis/')) { if (!requireRole(request, response, 'administracion')) return; return database.deleteAdditionalKpi(Number(url.pathname.split('/').pop())) ? sendJson(response, 200, { message: 'Indicador eliminado.' }) : sendJson(response, 404, { message: 'Indicador no encontrado.' }); }
    // Entrega las opciones de unidades y administra categorías y productos.
    if (request.method === 'GET' && url.pathname === '/api/order-options') { if (!requireRoles(request, response, ['administracion', 'ventas'])) return; return sendJson(response, 200, { products: database.listProducts(), units: database.listUnits() }); }
    if (request.method === 'POST' && url.pathname === '/api/units') { if (!requireRole(request, response, 'administracion')) return; const unit = await readBody(request), error = validateUnit(unit); if (error) return sendJson(response, 400, { message: error }); return sendJson(response, 201, database.createUnit(unit)); }
    if (request.method === 'PATCH' && /^\/api\/units\/\d+$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; const unit = await readBody(request), error = validateUnit(unit); if (error) return sendJson(response, 400, { message: error }); const updated = database.updateUnit(Number(url.pathname.split('/').pop()), unit); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Unidad de medida no encontrada.' }); }
    if (request.method === 'DELETE' && /^\/api\/units\/\d+$/.test(url.pathname)) { if (!requireRole(request, response, 'administracion')) return; return database.deleteUnit(Number(url.pathname.split('/').pop())) ? sendJson(response, 200, { message: 'Unidad de medida eliminada.' }) : sendJson(response, 404, { message: 'Unidad de medida no encontrada.' }); }
    if (request.method === 'GET' && url.pathname === '/api/admin/audit-log') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listAuditEvents()); }
    if (request.method === 'GET' && url.pathname === '/api/categories/inactive') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listInactiveCategories()); }
    if (request.method === 'POST' && url.pathname === '/api/categories') { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const category = await readBody(request); if (!category.name) return sendJson(response, 400, { message: 'Completa el nombre de la categoría.' }); return sendJson(response, 201, database.createCategory(category, actor)); }
    if (request.method === 'PATCH' && /^\/api\/categories\/\d+\/restore$/.test(url.pathname)) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const restored = database.reactivateCategory(Number(url.pathname.split('/')[3]), actor); return restored ? sendJson(response, 200, restored) : sendJson(response, 404, { message: 'Categoría inactiva no encontrada.' }); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/categories/')) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const category = await readBody(request); if (!category.name) return sendJson(response, 400, { message: 'Completa el nombre de la categoría.' }); const updated = database.updateCategory(Number(url.pathname.split('/').pop()), category, actor); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Categoría no encontrada.' }); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/categories/')) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; return database.deleteCategory(Number(url.pathname.split('/').pop()), actor) ? sendJson(response, 200, { message: 'Categoría eliminada.' }) : sendJson(response, 404, { message: 'Categoría no encontrada.' }); }
    if (request.method === 'GET' && url.pathname === '/api/products/inactive') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listInactiveProducts()); }
    if (request.method === 'POST' && url.pathname === '/api/products') { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const product = await readBody(request); if (!product.name || !product.categoryId) return sendJson(response, 400, { message: 'Completa nombre y categoría.' }); return sendJson(response, 201, database.createProduct(product, actor)); }
    if (request.method === 'PATCH' && /^\/api\/products\/\d+\/restore$/.test(url.pathname)) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const restored = database.reactivateProduct(Number(url.pathname.split('/')[3]), actor); return restored ? sendJson(response, 200, restored) : sendJson(response, 404, { message: 'Producto inactivo no encontrado.' }); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/products/')) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const product = await readBody(request); if (!product.name || !product.categoryId) return sendJson(response, 400, { message: 'Completa nombre y categoría.' }); const updated = database.updateProduct(Number(url.pathname.split('/').pop()), product, actor); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Producto no encontrado.' }); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/products/')) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; return database.deleteProduct(Number(url.pathname.split('/').pop()), actor) ? sendJson(response, 200, { message: 'Producto eliminado.' }) : sendJson(response, 404, { message: 'Producto no encontrado.' }); }
    // Restringe la administración de clientes y usuarios de ventas.
    if (request.method === 'GET' && url.pathname === '/api/clients') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listClients()); }
    if (request.method === 'GET' && url.pathname === '/api/clients/inactive') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listInactiveClients()); }
    if (request.method === 'POST' && url.pathname === '/api/clients') { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const client = await readBody(request); const error = validateClient(client); if (error) return sendJson(response, 400, { message: error }); if (!client.temporaryPassword || client.temporaryPassword.length < 8) return sendJson(response, 400, { message: 'La contraseña temporal debe tener al menos 8 caracteres.' }); return sendJson(response, 201, database.createClient(client, actor)); }
    if (request.method === 'PATCH' && /^\/api\/clients\/\d+\/restore$/.test(url.pathname)) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const id = Number(url.pathname.split('/')[3]); const restored = database.reactivateClient(id, actor); if (restored) revokeClientSessions(id); return restored ? sendJson(response, 200, restored) : sendJson(response, 404, { message: 'Cliente inactivo no encontrado.' }); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/clients/')) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const client = await readBody(request); const error = validateClient(client); if (error) return sendJson(response, 400, { message: error }); if (client.temporaryPassword && client.temporaryPassword.length < 8) return sendJson(response, 400, { message: 'La contraseña temporal debe tener al menos 8 caracteres.' }); const id = Number(url.pathname.split('/').pop()); const updated = database.updateClient(id, client, actor); if (updated && client.temporaryPassword) revokeClientSessions(id); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Cliente no encontrado.' }); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/clients/')) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const id = Number(url.pathname.split('/').pop()); if (!database.deleteClient(id, actor)) return sendJson(response, 404, { message: 'Cliente no encontrado.' }); revokeClientSessions(id); return sendJson(response, 200, { message: 'Cliente eliminado.' }); }
    if (request.method === 'GET' && url.pathname === '/api/sales-users') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listSalesUsers()); }
    if (request.method === 'GET' && url.pathname === '/api/sales-users/inactive') { if (!requireRole(request, response, 'administracion')) return; return sendJson(response, 200, database.listInactiveSalesUsers()); }
    if (request.method === 'POST' && url.pathname === '/api/sales-users') { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const user = await readBody(request); const error = validateSalesUser(user); if (error) return sendJson(response, 400, { message: error }); return sendJson(response, 201, database.createSalesUser(user, actor)); }
    if (request.method === 'PATCH' && /^\/api\/sales-users\/\d+\/restore$/.test(url.pathname)) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const id = Number(url.pathname.split('/')[3]); const restored = database.reactivateSalesUser(id, actor); return restored ? sendJson(response, 200, restored) : sendJson(response, 404, { message: 'Usuario de ventas inactivo no encontrado.' }); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/sales-users/')) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const user = await readBody(request); const error = validateSalesUser(user, false); if (error) return sendJson(response, 400, { message: error }); if (user.temporaryPassword && user.temporaryPassword.length < 8) return sendJson(response, 400, { message: 'La contraseña temporal debe tener al menos 8 caracteres.' }); const id = Number(url.pathname.split('/').pop()); const updated = database.updateSalesUser(id, user, actor); if (updated && user.temporaryPassword) revokeSalesUserSessions(id); return updated ? sendJson(response, 200, updated) : sendJson(response, 404, { message: 'Usuario de ventas no encontrado.' }); }
    if (request.method === 'DELETE' && url.pathname.startsWith('/api/sales-users/')) { const actor = requireRole(request, response, 'administracion'); if (!actor) return; const id = Number(url.pathname.split('/').pop()); if (!database.deleteSalesUser(id, actor)) return sendJson(response, 404, { message: 'Usuario de ventas no encontrado.' }); revokeSalesUserSessions(id); return sendJson(response, 200, { message: 'Usuario de ventas eliminado.' }); }
    // Consulta y actualiza pedidos y cotizaciones según el rol del usuario.
    if (request.method === 'GET' && url.pathname === '/api/orders') { if (!requireRoles(request, response, ['administracion', 'ventas'])) return; return sendJson(response, 200, database.listOrders()); }
    if (request.method === 'GET' && url.pathname.startsWith('/api/orders/')) { const session = getSession(request); if (!session) return sendJson(response, 401, { message: 'Inicia sesión para consultar un pedido.' }); const code = decodeURIComponent(url.pathname.split('/').pop()).toUpperCase(); const order = session.role === 'administracion' ? database.getOrderByCode(code) : database.listOrdersByClient(session.clientId).find((item) => item.code === code); return order ? sendJson(response, 200, order) : sendJson(response, 404, { message: 'No encontramos ese pedido asociado a tu cuenta.' }); }
    if (request.method === 'PATCH' && /^\/api\/orders\/[^/]+\/items$/.test(url.pathname)) { if (!requireRoles(request, response, ['administracion', 'ventas'])) return; const code = decodeURIComponent(url.pathname.split('/')[3]).toUpperCase(); const order = database.updateOrderItems(code, await readBody(request)); return order ? sendJson(response, 200, order) : sendJson(response, 404, { message: 'Pedido no encontrado.' }); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/orders/')) { if (!requireRoles(request, response, ['administracion', 'ventas'])) return; const update = await readBody(request); if (!allowedStatuses.includes(update.status)) return sendJson(response, 400, { message: 'Actualización inválida.' }); const code = decodeURIComponent(url.pathname.split('/').pop()).toUpperCase(); const previous = database.getOrderByCode(code); const order = database.updateOrderStatus(code, update.status); if (order && update.status === 'Pedido en camino' && previous?.status !== 'Pedido en camino') email.notifyOrderInTransit(order).catch((error) => console.log(`No se pudo notificar el pedido ${order.code}: ${error.message}`)); return order ? sendJson(response, 200, order) : sendJson(response, 404, { message: 'Pedido no encontrado.' }); }
    if (request.method === 'GET' && url.pathname === '/api/quotes') { if (!requireRoles(request, response, ['administracion', 'ventas'])) return; return sendJson(response, 200, database.listQuotes()); }
    if (request.method === 'PATCH' && url.pathname.startsWith('/api/quotes/')) { if (!requireRoles(request, response, ['administracion', 'ventas'])) return; const quote = database.updateQuoteAdmin(Number(url.pathname.split('/').pop()), await readBody(request)); return quote ? sendJson(response, 200, quote) : sendJson(response, 400, { message: 'Solo se pueden editar solicitudes de pedido pendientes.' }); }
    if (request.method === 'POST' && /^\/api\/quotes\/\d+\/orders$/.test(url.pathname)) { if (!requireRoles(request, response, ['administracion', 'ventas'])) return; const details = await readBody(request); if (!Array.isArray(details.items) || !details.items.length || !details.estimatedDeliveryDate) return sendJson(response, 400, { message: 'Agrega productos y una fecha estimada de entrega.' }); const order = database.createOrderFromQuote(Number(url.pathname.split('/')[3]), details); email.notifyOrderCreated(order).catch((error) => console.log(`No se pudo notificar el pedido ${order.code}: ${error.message}`)); return sendJson(response, 201, { message: 'Pedido creado.', order }); }
    if (request.method === 'POST' && url.pathname === '/api/quotes') { const quote = await readBody(request); const session = getSession(request); const client = session?.role === 'cliente' ? database.getClientById(session.clientId) : null; const quoteData = client ? { ...quote, name: client.name, email: client.email, phone: client.phone } : quote; const error = validateQuoteContact(quoteData); if (error) return sendJson(response, 400, { message: error }); const createdQuote = database.createQuote(quoteData); email.notifyNewQuote(createdQuote); return sendJson(response, 201, { message: 'Recibimos tu solicitud. Te contactaremos pronto.' }); }
    // Entrega las páginas, scripts, estilos e imágenes del frontend.
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) return serveFile(response, 'index.html', 'text/html; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/login') return serveFile(response, 'login.html', 'text/html; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/cuenta') return serveFile(response, 'cuenta.html', 'text/html; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/ventas') { const session = getSession(request); if (!session) { response.writeHead(302, { Location: '/login' }); return response.end(); } if (session.role !== 'ventas') { response.writeHead(302, { Location: session.role === 'administracion' ? '/admin' : '/cuenta' }); return response.end(); } return serveFile(response, 'ventas.html', 'text/html; charset=utf-8'); }
    if (request.method === 'GET' && url.pathname === '/admin') { const session = getSession(request); if (!session) { response.writeHead(302, { Location: '/login' }); return response.end(); } if (session.role !== 'administracion') { response.writeHead(302, { Location: session.role === 'ventas' ? '/ventas' : '/cuenta' }); return response.end(); } return serveFile(response, 'admin.html', 'text/html; charset=utf-8'); }
    if (request.method === 'GET' && url.pathname === '/styles.css') return serveFile(response, 'styles.css', 'text/css; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/app.js') return serveFile(response, 'app.js', 'application/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/admin.js') return serveFile(response, 'admin.js', 'application/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/login.js') return serveFile(response, 'login.js', 'application/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/cuenta.js') return serveFile(response, 'cuenta.js', 'application/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/ventas.js') return serveFile(response, 'ventas.js', 'application/javascript; charset=utf-8');
    if (request.method === 'GET' && url.pathname === '/document-table.js') return serveFile(response, 'document-table.js', 'application/javascript; charset=utf-8');
    // Entrega al navegador el manifiesto que describe el nombre, los colores y el icono del sitio.
    if (request.method === 'GET' && url.pathname === '/site.webmanifest') return serveFile(response, 'site.webmanifest', 'application/manifest+json; charset=utf-8');
    // Mantiene una URL estable para buscadores y una ruta tradicional de compatibilidad.
    if (request.method === 'GET' && (url.pathname === '/favicon.png' || url.pathname === '/favicon.ico')) return serveFile(response, 'assets/favicon-costa-grande.png', 'image/png');
    if (request.method === 'GET' && url.pathname === '/assets/almacen-costa-grande.png') return serveFile(response, 'assets/almacen-costa-grande.png', 'image/png');
    if (request.method === 'GET' && url.pathname === '/assets/logo-negocios-costa-grande.png') return serveFile(response, 'assets/logo-negocios-costa-grande.png', 'image/png');
    if (request.method === 'GET' && url.pathname === '/assets/favicon-costa-grande.png') return serveFile(response, 'assets/favicon-costa-grande.png', 'image/png');
    if (request.method === 'GET' && url.pathname === '/assets/catalog-loading-groceries-v3.webp') return serveFile(response, 'assets/catalog-loading-groceries-v3.webp', 'image/webp');
    response.writeHead(404); response.end('No encontrado');
  } catch (error) { sendJson(response, error.statusCode || 400, { message: error.message || 'No pudimos procesar la solicitud.' }); }
});
// Fija límites de tiempo y conexiones para el servidor HTTP.
server.headersTimeout = 15 * 1000;
server.requestTimeout = 30 * 1000;
server.keepAliveTimeout = 5 * 1000;
server.maxConnections = Number(process.env.MAX_CONNECTIONS || 500);
// Escucha en todas las interfaces para que el proxy del alojamiento pueda alcanzar la aplicación.
server.on('error', (error) => console.error(`No fue posible iniciar el servidor en el puerto ${port}:`, error));
server.listen(port, host, () => {
  console.log(`MVP listo en http://${host}:${port}`);
  const { syncedAt } = database.getErpProductSyncStatus();
  if (syncedAt) {
    const elapsed = Date.now() - Date.parse(syncedAt);
    scheduleAutomaticErpSync(erpSyncIntervalMs - elapsed);
  }
});
