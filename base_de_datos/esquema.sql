PRAGMA foreign_keys = ON;

-- DATOS MAESTROS: organiza las categorías, unidades y configuración de la empresa.
CREATE TABLE IF NOT EXISTS categorias_producto (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT NOT NULL UNIQUE,
  descripcion TEXT,
  id_categoria_padre INTEGER,
  imagen_url TEXT,
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
  FOREIGN KEY (id_categoria_padre) REFERENCES categorias_producto(id)
);

CREATE TABLE IF NOT EXISTS unidades_medida (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT NOT NULL UNIQUE,
  abreviatura TEXT NOT NULL UNIQUE,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1))
);

CREATE TABLE IF NOT EXISTS configuracion_empresa (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  numero_whatsapp TEXT,
  telefono_contacto TEXT,
  correo_contacto TEXT,
  facebook_url TEXT,
  instagram_url TEXT,
  linkedin_url TEXT,
  firma_correo TEXT,
  sobre_nosotros_descripcion TEXT,
  sobre_nosotros_imagen TEXT,
  proposito TEXT,
  mision TEXT,
  vision TEXT,
  imagen_popup_publicitario TEXT,
  clientes_historicos INTEGER NOT NULL DEFAULT 0 CHECK (clientes_historicos >= 0),
  fecha_actualizacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Guarda los asuntos y contenidos de las notificaciones por correo.
CREATE TABLE IF NOT EXISTS plantillas_correo (
  tipo TEXT PRIMARY KEY,
  asunto TEXT NOT NULL,
  cuerpo TEXT NOT NULL,
  fecha_actualizacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Organiza las secciones editables de la política de privacidad pública.
CREATE TABLE IF NOT EXISTS secciones_politica_privacidad (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  titulo TEXT NOT NULL,
  contenido TEXT NOT NULL,
  orden INTEGER NOT NULL DEFAULT 0,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_actualizacion TEXT
);

-- Guarda los indicadores adicionales que aparecen en la página pública.
CREATE TABLE IF NOT EXISTS kpis_adicionales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  titulo TEXT NOT NULL,
  valor TEXT NOT NULL,
  descripcion TEXT,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Registra los acontecimientos de la línea de tiempo.
CREATE TABLE IF NOT EXISTS hitos_historia (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  anio INTEGER NOT NULL UNIQUE,
  titulo TEXT NOT NULL,
  descripcion TEXT NOT NULL,
  imagen_url TEXT,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CONTENIDO COMERCIAL: guarda las imágenes y aliados visibles en la web.
CREATE TABLE IF NOT EXISTS banners_publicitarios (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  titulo TEXT NOT NULL,
  descripcion TEXT,
  texto_boton TEXT,
  enlace TEXT,
  imagen_url TEXT,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_actualizacion TEXT
);

CREATE TABLE IF NOT EXISTS socios_comerciales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT NOT NULL,
  imagen_url TEXT NOT NULL,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_actualizacion TEXT
);

-- Guarda direcciones, horarios y coordenadas de los puntos de recojo.
CREATE TABLE IF NOT EXISTS puntos_atencion (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre TEXT NOT NULL,
  direccion TEXT NOT NULL,
  horario_atencion TEXT NOT NULL DEFAULT '7am a 6pm',
  latitud REAL,
  longitud REAL,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1)),
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_actualizacion TEXT
);

CREATE TABLE IF NOT EXISTS productos (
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

CREATE TABLE IF NOT EXISTS sincronizacion_productos_erp (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  fecha_sincronizacion TEXT NOT NULL,
  total INTEGER NOT NULL,
  nuevos INTEGER NOT NULL,
  actualizados INTEGER NOT NULL,
  sin_cambios INTEGER NOT NULL,
  productos_locales_archivados INTEGER NOT NULL,
  completo INTEGER NOT NULL DEFAULT 1 CHECK (completo IN (0, 1))
);

-- CLIENTES Y COTIZACIONES: relaciona usuarios, clientes y productos solicitados.
CREATE TABLE IF NOT EXISTS clientes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tipo_documento TEXT,
  numero_documento TEXT,
  razon_social TEXT,
  nombre_contacto TEXT NOT NULL,
  correo TEXT NOT NULL UNIQUE,
  telefono TEXT,
  direccion TEXT,
  departamento TEXT,
  provincia TEXT,
  distrito TEXT,
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  activo INTEGER NOT NULL DEFAULT 1 CHECK (activo IN (0, 1))
);

CREATE TABLE IF NOT EXISTS usuarios (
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

-- Conserva únicamente los datos laborales específicos del personal de ventas.
-- Las credenciales, el rol y el estado de acceso pertenecen a usuarios.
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

CREATE TABLE IF NOT EXISTS cotizaciones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  codigo TEXT NOT NULL UNIQUE,
  id_cliente INTEGER NOT NULL,
  estado TEXT NOT NULL DEFAULT 'Pendiente' CHECK (estado IN ('Pendiente', 'Enviada', 'Aceptada', 'Rechazada', 'Vencida')),
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_vencimiento TEXT,
  observaciones TEXT,
  FOREIGN KEY (id_cliente) REFERENCES clientes(id)
);

CREATE TABLE IF NOT EXISTS detalle_cotizaciones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_cotizacion INTEGER NOT NULL,
  id_producto INTEGER,
  descripcion_producto TEXT NOT NULL,
  cantidad NUMERIC NOT NULL CHECK (cantidad > 0),
  precio_unitario NUMERIC NOT NULL CHECK (precio_unitario >= 0),
  id_unidad_medida INTEGER,
  FOREIGN KEY (id_cotizacion) REFERENCES cotizaciones(id) ON DELETE CASCADE,
  FOREIGN KEY (id_producto) REFERENCES productos(id),
  FOREIGN KEY (id_unidad_medida) REFERENCES unidades_medida(id)
);

-- PEDIDOS Y SEGUIMIENTO: registra productos, estado y cambios de cada pedido.
CREATE TABLE IF NOT EXISTS pedidos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  codigo TEXT NOT NULL UNIQUE,
  id_cliente INTEGER NOT NULL,
  id_cotizacion INTEGER,
  estado TEXT NOT NULL DEFAULT 'Pedido en curso' CHECK (estado IN ('Pedido en curso', 'Pedido en camino', 'Pedido entregado', 'Cancelado')),
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_estimada_entrega TEXT,
  fecha_entrega TEXT,
  observaciones TEXT,
  FOREIGN KEY (id_cliente) REFERENCES clientes(id),
  FOREIGN KEY (id_cotizacion) REFERENCES cotizaciones(id)
);

CREATE TABLE IF NOT EXISTS detalle_pedidos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pedido INTEGER NOT NULL,
  id_producto INTEGER,
  descripcion_producto TEXT NOT NULL,
  cantidad NUMERIC NOT NULL CHECK (cantidad > 0),
  precio_unitario NUMERIC NOT NULL CHECK (precio_unitario >= 0),
  id_unidad_medida INTEGER,
  FOREIGN KEY (id_pedido) REFERENCES pedidos(id) ON DELETE CASCADE,
  FOREIGN KEY (id_producto) REFERENCES productos(id),
  FOREIGN KEY (id_unidad_medida) REFERENCES unidades_medida(id)
);

CREATE TABLE IF NOT EXISTS historial_estados_pedido (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  id_pedido INTEGER NOT NULL,
  estado TEXT NOT NULL CHECK (estado IN ('Pedido en curso', 'Pedido en camino', 'Pedido entregado', 'Cancelado')),
  fecha_registro TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  comentario TEXT,
  FOREIGN KEY (id_pedido) REFERENCES pedidos(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS registro_auditoria_administrativa (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entidad TEXT NOT NULL CHECK (entidad IN ('cliente', 'usuario_ventas', 'producto', 'categoria')),
  id_entidad INTEGER NOT NULL,
  nombre_entidad TEXT NOT NULL DEFAULT '',
  accion TEXT NOT NULL CHECK (accion IN ('creado', 'modificado', 'desactivado', 'reactivado')),
  id_actor INTEGER NOT NULL,
  correo_actor TEXT NOT NULL,
  rol_actor TEXT NOT NULL,
  campos_modificados TEXT NOT NULL DEFAULT '[]',
  fecha TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Conserva los datos y la referencia al CV de cada postulación laboral.
CREATE TABLE IF NOT EXISTS postulaciones_laborales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nombres TEXT NOT NULL,
  apellidos TEXT NOT NULL,
  tipo_documento TEXT NOT NULL DEFAULT 'DNI' CHECK (tipo_documento IN ('DNI', 'CE')),
  dni TEXT NOT NULL,
  archivo_cv TEXT NOT NULL,
  nombre_original_cv TEXT NOT NULL,
  tamano_cv INTEGER NOT NULL,
  fecha_creacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  fecha_actualizacion TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (tipo_documento, dni)
);

-- Acelera las consultas por categoría, cliente, usuario y pedido.
CREATE INDEX IF NOT EXISTS indice_productos_categoria ON productos(id_categoria);
CREATE INDEX IF NOT EXISTS indice_cotizaciones_cliente ON cotizaciones(id_cliente);
CREATE UNIQUE INDEX IF NOT EXISTS indice_usuarios_cliente_unico ON usuarios(id_cliente) WHERE id_cliente IS NOT NULL;
CREATE INDEX IF NOT EXISTS indice_perfiles_ventas_usuario ON perfiles_ventas(id_usuario);
CREATE INDEX IF NOT EXISTS indice_pedidos_cliente ON pedidos(id_cliente);
CREATE INDEX IF NOT EXISTS indice_historial_pedido ON historial_estados_pedido(id_pedido);
CREATE INDEX IF NOT EXISTS indice_auditoria_fecha ON registro_auditoria_administrativa(fecha DESC, id DESC);
