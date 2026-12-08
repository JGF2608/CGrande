# Guía de la base de datos

La base local está en el archivo `mvp_catalogo.db`. Es el lugar donde, en la siguiente etapa, se guardarán los datos de forma permanente.

## Tablas creadas

| Tabla | Contenido |
|---|---|
| `categorias_producto` | Familias o categorías de productos. |
| `unidades_medida` | Unidad, caja, kg, metro y otras medidas. |
| `productos` | Catálogo de productos. |
| `clientes` | Personas o empresas que cotizan o compran. |
| `usuarios` | Credenciales y rol de administración, cliente o ventas. |
| `perfiles_ventas` | Nombre, código, teléfono y documento del personal de ventas. |
| `cotizaciones` | Cabecera de cada cotización, con código `COT-XXXX`. |
| `detalle_cotizaciones` | Productos, cantidades y precios de una cotización. |
| `pedidos` | Cabecera de cada pedido, con código `PED-XXXX`. |
| `detalle_pedidos` | Productos, cantidades y precios de un pedido. |
| `historial_estados_pedido` | Registro de los cambios de estado del pedido. |
| `registro_auditoria_administrativa` | Actor, fecha, acción, tipo, nombre y campos modificados para clientes, usuarios de ventas, productos y categorías. |

## Relación entre las tablas

```text
categorias_producto ──┐
unidades_medida ──────┼── productos
                       │
clientes ── usuarios (rol cliente)
    │
    ├── cotizaciones ────── detalle_cotizaciones ── productos
    │       └── el teléfono se obtiene del cliente relacionado
    └── pedidos ─────────── detalle_pedidos ─────── productos
            │
            └── historial_estados_pedido

usuarios (rol ventas) ── perfiles_ventas
```

Todas las credenciales se administran en `usuarios`. Los datos exclusivos del personal comercial se mantienen en `perfiles_ventas`, relacionados uno a uno con su cuenta. Una cotización o un pedido puede incluir varios productos.

## Situación actual

La web ya está conectada a estas tablas. Al crear o editar un producto, enviar una cotización, crear un pedido o cambiar su estado, la información queda guardada en `mvp_catalogo.db`.

El panel administrativo conserva desde su implementación los cambios de clientes, usuarios de ventas, productos y categorías. El registro guarda el ID, correo y rol del actor, la acción, la entidad, el nombre del registro y los nombres de los campos afectados; no almacena contraseñas, hashes ni valores anteriores o nuevos. Los cambios anteriores a la implementación no se pueden reconstruir.

## Consulta de productos del ERP

La ruta administrativa `GET /api/erp/products` consulta en vivo, en modo de solo lectura, la tabla `producto` de PostgreSQL. Por defecto usa el esquema `public`; `ERP_DB_SCHEMA=backup` permite consultar una copia de pruebas explícitamente configurada. Requiere una sesión de administración y devuelve `code`, `name`, `description` (vacía por ahora) y `referencePrice`. La ruta del catálogo actual (`/api/products`) sigue usando SQLite.

Desde Administración > Catálogo, el botón **Sincronizar ahora** guarda el código ERP en `productos.codigo_erp`, junto con el nombre y el precio referencial. `productos.id` es la clave primaria estable del catálogo; `codigo_erp` es una referencia externa única y opcional, no una clave primaria ni un código web. Los productos creados manualmente no necesitan código ERP. La tabla también contiene categoría, descripción, imagen, unidad y el estado del producto (`activo`, `en revisión` o `inactivo`), además de la presencia y fecha de sincronización ERP. Las sincronizaciones repetidas buscan por `codigo_erp`, actualizan los datos que administra el ERP y conservan los datos editoriales de la web. Los productos nuevos se crean como `en revisión`, inactivos y no se publican automáticamente. Al migrar una base de datos existente, se guarda una copia previa `mvp_catalogo.pre-erp-code-migration.db`; la migración convierte el antiguo `codigo` en `codigo_erp` y conserva sus valores para no perder la vinculación ERP ni los datos editoriales. La migración de la tabla anterior `productos_erp` también conserva su respaldo `mvp_catalogo.pre-erp-products-unification.db`. En la primera sincronización completa, los productos locales cuyo `codigo_erp` no exista en el ERP se desactivan del catálogo, pero sus filas no se eliminan. Después de la primera sincronización correcta, el servidor repite la sincronización cada 24 horas; el botón permite ejecutarla antes. Si el ERP devuelve una lista vacía, no se archiva ni modifica ningún producto.

El botón **Exportar a Excel (.xlsx)** consulta el catálogo completo del ERP en vivo y lo combina con la información web local disponible, incluidos ID de producto web, categoría, descripción, imagen, unidad y estado `activo`, `en revisión` o `inactivo`. No incluye una columna de código web; `Código ERP` muestra la referencia externa usada para futuras sincronizaciones. También agrega registros locales que no estén actualmente en el ERP. Los productos en revisión ya tienen una fila e ID en `productos`, con `codigo_erp`, nombre y precio, pero permanecen inactivos y sin asignación editorial hasta su revisión. Las fechas se muestran en hora de Perú; no se incluyen algunos campos internos, como los ID de categoría y unidad ni la abreviatura de unidad. El libro contiene la hoja **Productos** con encabezados congelados y filtros, y la hoja **Atributos** con las categorías y unidades web activas disponibles. Exportar no modifica la base de datos ni depende del límite temporal usado por el botón de sincronización.

El formulario **Actualización masiva desde Excel** acepta el `.xlsx` exportado y actualiza las filas existentes identificadas por `ID producto web`. Solo importa descripción, categoría, unidad, imagen y `Activo en web`; los códigos, nombres y precios ERP no se modifican. Las celdas vacías conservan el valor actual. Las categorías y unidades deben coincidir con valores activos de la hoja **Atributos**; para publicar un producto, debe tener categoría e imagen. Las filas editadas sin ID, los IDs inexistentes, duplicados o valores inválidos rechazan el lote completo. Las imágenes en la hoja se indican como URL HTTP(S), ruta de imagen de producto o símbolo corto; no se importan imágenes binarias incrustadas en Excel.

El mismo botón también admite un ZIP de imágenes, solo o junto con el Excel. Cada archivo debe llamarse únicamente con el número del código ERP, por ejemplo `12345.webp`; la vinculación ignora el texto del código y conserva los ceros iniciales. Si existe un código ERP compuesto solo por números que coincide exactamente, se prioriza sobre los códigos alfanuméricos. Se aceptan PNG, JPG y WebP, hasta 5 MB por imagen, 10 000 imágenes y 250 MB descomprimidos; el ZIP puede pesar hasta 100 MB. Los nombres duplicados, los formatos no válidos y los códigos ERP ambiguos se rechazan para evitar asignaciones incorrectas. Las imágenes sin producto coincidente se informan y no modifican productos. Si se seleccionan ambos archivos, el Excel se procesa primero y el ZIP después; cada resultado se informa por separado. El Excel tiene un límite de 10 MB y 10 000 filas.

La consulta usa `codigo`, `nombre` y `precio_va`. La columna de precio se puede cambiar mediante `ERP_PRODUCT_PRICE_COLUMN` a `precio_com` o `precio_vb`. `ERP_DB_SCHEMA` solo acepta `public` o `backup`, y la columna de precio solo acepta esas tres opciones; valores arbitrarios se rechazan antes de conectar. En producción, mantén `ERP_DB_SCHEMA=public`; configura `backup` únicamente en desarrollo cuando la copia de prueba exista y el usuario de conexión tenga permisos de solo lectura sobre ella. La tabla de `backup` es una instantánea y no se sincroniza automáticamente.

Configura `ERP_DB_HOST`, `ERP_DB_PORT`, `ERP_DB_NAME`, `ERP_DB_USER` y `ERP_DB_PASSWORD` en el entorno privado del servidor. TLS se mantiene activo por defecto (`ERP_DB_SSL=true`); desactívalo solo si el administrador de PostgreSQL confirma que el servidor no lo admite. La cuenta debe tener permiso de lectura sobre la tabla del esquema configurado. No incluyas credenciales en Git ni las compartas por chat.

## Cuentas administradoras en CWP

Las cuentas administrativas se guardan en la base SQLite local de cada instalación web; no se crean ni se validan en la BD del ERP. Desarrollo y producción deben usar su propia carpeta de datos.

Los comandos `admin:create` y `admin:reset` se ejecutan desde la carpeta del proyecto, en una terminal interactiva y con el usuario del sistema que opera la aplicación en CWP. Ambos muestran la ruta de la BD y requieren escribirla completa para confirmar. La contraseña se solicita dos veces sin mostrarse y debe tener al menos 12 caracteres. Antes de cambiar la BD se crea una copia en `backups/` dentro de su carpeta de datos.

Para desarrollo:

```bash
cd /home/cgrande/apps/CGrande-desarrollo
npm run admin:create -- --data-dir /home/cgrande/apps/CGrande-desarrollo/base_de_datos
npm run admin:reset -- --email administrador@costagrande.com --data-dir /home/cgrande/apps/CGrande-desarrollo/base_de_datos
```

Para producción:

```bash
cd /opt/costa-grande/releases/current
npm run admin:create -- --data-dir /opt/costa-grande/releases/current/base_de_datos
npm run admin:reset -- --email administrador@costagrande.com --data-dir /opt/costa-grande/releases/current/base_de_datos
```

Los ejemplos suponen que `APP_DATA_DIR` no está configurado, en cuyo caso la aplicación guarda la BD en `base_de_datos/` dentro del proyecto. Si CWP configura otro `APP_DATA_DIR`, reemplaza el valor de `--data-dir` por esa ruta absoluta. El comando requiere este parámetro deliberadamente para no elegir una base distinta si la terminal no recibe las variables del proceso web:

```bash
npm run admin:create -- --data-dir /ruta/absoluta/configurada/en/CWP
npm run admin:reset -- --email administrador@costagrande.com --data-dir /ruta/absoluta/configurada/en/CWP
```

`admin:create` no reemplaza cuentas existentes; permite crear otra cuenta con correo diferente. Para la cuenta existente se debe usar `admin:reset`. El restablecimiento no activa cuentas deshabilitadas. Después de restablecer una contraseña, reinicia la aplicación desde CWP para cerrar las sesiones que seguían activas. La eliminación de la contraseña predeterminada del código no cambia automáticamente las cuentas que ya están guardadas en cada BD: restablécelas por separado en desarrollo y producción.
