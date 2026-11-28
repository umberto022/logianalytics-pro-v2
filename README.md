# LogiAnalytics Pro V2

Aplicación web para pequeñas y medianas empresas de República Dominicana que venden y distribuyen productos:
ventas y caja, inventario, compras y recepciones, insumos y producción, clientes, proveedores, rutas y
rentabilidad, con un catálogo público opcional para recibir solicitudes. Cada empresa trabaja en su propio
espacio y sus empleados entran con un rol por departamento.

**Versión publicada:** <https://logianalytics-pro-v2.vercel.app>

> Este repositorio es público. No contiene credenciales ni datos de clientes: toda la configuración va en
> variables de entorno, y los ejemplos de este documento usan valores ficticios.

## Contenido

- [Cómo abrir la versión publicada](#cómo-abrir-la-versión-publicada)
- [Qué incluye](#qué-incluye)
- [Arquitectura](#arquitectura)
- [Flujos principales](#flujos-principales)
- [Estado de las funciones](#estado-de-las-funciones)
- [Ejecutarla en local](#ejecutarla-en-local)
- [Variables de entorno](#variables-de-entorno)
- [Pruebas](#pruebas)
- [Publicación](#publicación)
- [Documentación](#documentación)

## Cómo abrir la versión publicada

1. Abra <https://logianalytics-pro-v2.vercel.app> y vaya a iniciar sesión (`/login`). Se entra con correo y
   contraseña o con Google.
2. Una empresa nueva se registra en `/register`. La cuenta queda **pendiente**: el acceso es cerrado y un
   operador de la plataforma debe aprobar la empresa antes de que pueda usar la aplicación. Mientras tanto se
   muestra una pantalla de espera con el contacto.
3. Al entrar por primera vez con la empresa ya aprobada, un asistente de tres pasos configura lo básico y
   ofrece cargar **datos de ejemplo** para recorrer los módulos.
4. Por dónde empezar: **Dashboard** para el resumen, **Inventario** para cargar productos (a mano o por CSV),
   **Ventas** para registrar la primera venta y **Equipo** para crear las cuentas de los empleados.

No hay una cuenta de demostración pública. La aplicación se puede instalar como PWA desde el navegador.

## Qué incluye

| Módulo | Qué hace | Quién lo usa |
|---|---|---|
| Dashboard | Indicadores, gráficas y alertas de stock | Todos, según su rol |
| Ventas y caja | Venta con varias líneas, venta rápida, recibo imprimible, apertura y cierre de caja | Administración, Ventas |
| Cuentas por cobrar | Ventas a crédito: vencidas, próximas y al día | Administración, Ventas |
| Clientes | Fichas de clientes y su historial de compras | Administración, Ventas |
| Inventario | Productos, fotos, QR por SKU, ajustes, conteos, importación CSV, historial de precios | Administración, Logística (Ventas solo consulta) |
| Compras y recepciones | Órdenes de compra y recepción con escáner, serie, lote y foto | Administración, Compras, Logística |
| Proveedores | Fichas de proveedores | Administración, Compras |
| Insumos y producción | Materia prima y costo real de fabricación | Administración |
| Rutas y rentabilidad | Mapa y análisis por ruta, producto y margen | Administración (Logística gestiona las rutas) |
| Catálogo público y solicitudes | Página pública de productos que recibe solicitudes de cotización | Módulo opcional, se activa por empresa |
| Equipo | Altas de empleados y cambio de rol | Administración |
| Panel de operador | Aprobar, suspender o cancelar empresas y gestionar sus equipos | Operador de la plataforma |

Roles por departamento: `admin`, `ventas`, `compras` y `logistica`. El permiso se comprueba en la interfaz y,
sobre todo, en las reglas de Firestore y en las rutas del servidor.

## Arquitectura

Colores de los diagramas: azul = quien inicia · verde = resultado para el usuario · rojo = bloqueo ·
ámbar = depende de configuración o credenciales · gris = retirado o pendiente.

```mermaid
flowchart TB
  subgraph nav["Navegador · Next.js 14 con App Router, React 18 y Tailwind"]
    publico["Páginas públicas<br/>inicio, login, registro, términos<br/>catálogo público /c/slug"]
    app["Aplicación privada<br/>módulos por rol<br/>PWA con service worker"]
  end

  subgraph srv["Vercel · rutas /api y tareas programadas"]
    apiPublica["Rutas públicas<br/>catálogo y solicitud"]
    apiUsuario["Rutas con sesión<br/>ventas, equipo, estado de la empresa,<br/>firma de subida, e-CF"]
    cron(["Cron de Vercel<br/>mensual y diario<br/>CRON_SECRET"])
    apiCron["Tareas programadas<br/>reporte mensual<br/>cola de WhatsApp"]
    admin["Firebase Admin SDK<br/>FIREBASE_SERVICE_ACCOUNT_JSON"]
  end

  subgraph fb["Firebase"]
    auth["Authentication<br/>correo y contraseña · Google"]
    fs[("Firestore<br/>datos por empresa<br/>reglas por rol y<br/>estado de la empresa")]
    fcm["Cloud Messaging<br/>avisos push"]
  end

  subgraph ext["Servicios externos"]
    cloud["Cloudinary<br/>fotos de productos,<br/>recepciones, perfiles y logos"]
    resend["Resend<br/>correo del reporte mensual"]
    meta["WhatsApp Cloud API<br/>envío apagado por defecto"]
    alanube["Alanube · e-CF de la DGII<br/>preparado, sin cuenta"]
  end

  publico --> apiPublica
  app -->|"token de sesión"| apiUsuario
  app --> auth
  app -->|"lo que permiten las reglas"| fs
  app -->|"subida firmada"| cloud
  cron --> apiCron
  apiPublica --> admin
  apiUsuario --> admin
  apiCron --> admin
  admin --> fs
  admin -.-> fcm
  apiCron --> resend
  apiCron -.-> meta
  apiUsuario -.-> alanube

  classDef inicio fill:#dbeafe,stroke:#1d4ed8,color:#0b1f4d
  classDef dato fill:#e6f4ea,stroke:#1e7b34,color:#0b2e13
  classDef config fill:#fff4d6,stroke:#9a6700,color:#3d2a00
  classDef pendiente fill:#e5e7eb,stroke:#6b7280,color:#1f2937
  class publico,app inicio
  class fs dato
  class admin,cloud,resend,fcm,cron config
  class meta,alanube pendiente
```

- **Dos caminos hacia los datos.** El navegador lee y escribe en Firestore directamente, limitado por las
  reglas (`firestore.rules`). Las operaciones que no deben quedar en manos del navegador, como registrar una
  venta, van por una ruta `/api` que valida la sesión y escribe con el Admin SDK.
- **Datos por empresa.** Las colecciones se organizan por el identificador de la empresa (`workspaceId`), que
  comparten todos sus empleados. Las reglas exigen que la empresa esté activa y que el rol tenga permiso.
- **Costo y ganancia según el perfil.** Administración ve costo, ganancia y margen; Compras y Logística ven
  el costo de compra; Ventas no ve ninguno de los tres, ni en pantalla ni en los datos que recibe. Ver
  [docs/COSTOS_POR_PERFIL.md](docs/COSTOS_POR_PERFIL.md).
- **Sin servidor propio.** Vercel publica la aplicación y ejecuta las rutas `/api` y las tareas programadas
  de `vercel.json`. Firebase guarda la autenticación y los datos. No hay middleware.
- **Fuera del dibujo, para no recargarlo.** El mapa de rutas usa teselas de OpenStreetMap. El servidor firma
  cada subida a Cloudinary antes de que el navegador la envíe. Los avisos de WhatsApp tienen además un webhook
  de entrada (`/api/webhooks/whatsapp`) para los estados del mensaje y pueden reintentarse con QStash. El
  webhook de Stripe sigue en el código, pero está desactivado.
- **Qué depende de credenciales.** Sin las variables web de Firebase la aplicación no arranca. Sin la cuenta
  de servicio fallan las rutas del servidor (ventas, equipo, panel de operador). Cloudinary, Resend, los
  avisos push, WhatsApp, QStash y Alanube son opcionales y cada uno tiene su propia guarda: si falta su
  configuración, esa función responde con un error claro o no hace nada.

## Flujos principales

### 1. Alta de una empresa y acceso de su equipo

```mermaid
flowchart TD
  a1(["Dueño de la empresa<br/>se registra con correo o con Google"])
  a2["Se crea su perfil<br/>rol admin, empresa propia<br/>estado pending"]
  a3["Pantalla de espera<br/>con el contacto"]
  d1{"El operador de la plataforma<br/>revisa la empresa en /admin"}
  a4["Empresa active"]
  x1["Suspendida o cancelada<br/>acceso bloqueado"]
  a5["Asistente de inicio en tres pasos<br/>datos de ejemplo opcionales"]
  a6(["Dashboard y módulos<br/>según el rol"])
  e1["El admin crea a sus empleados en Equipo<br/>con rol ventas, compras o logistica"]
  e2(["El empleado entra con su cuenta<br/>y ve solo sus módulos"])

  a1 --> a2 --> a3 --> d1
  d1 -->|aprueba| a4
  d1 -->|"suspende o cancela"| x1
  a4 --> a5 --> a6
  a6 --> e1 --> e2

  classDef inicio fill:#dbeafe,stroke:#1d4ed8,color:#0b1f4d
  classDef resultado fill:#e6f4ea,stroke:#1e7b34,color:#0b2e13
  classDef bloqueo fill:#fdecea,stroke:#b3261e,color:#410e0b
  classDef espera fill:#fff4d6,stroke:#9a6700,color:#3d2a00
  class a1 inicio
  class a4,a6,e2 resultado
  class x1 bloqueo
  class a3 espera
```

- En cada inicio de sesión la aplicación consulta el estado de la empresa en el servidor. Las reglas de
  Firestore también lo comprueban, así que una empresa no activa no puede leer ni escribir datos.
- Google se abre en una ventana emergente en escritorio y por redirección en el teléfono.
- Los empleados no se invitan por correo: el administrador crea la cuenta y entrega la contraseña.

### 2. Registro de una venta

```mermaid
sequenceDiagram
  autonumber
  actor V as Vendedor (admin o ventas)
  participant A as Aplicación
  participant S as Servidor /api/ventas/registrar
  participant F as Firestore

  V->>A: Arma el carrito<br/>o usa la venta rápida
  A->>A: Genera un identificador de operación<br/>y lo conserva en los reintentos
  A->>S: POST con el token de sesión
  S->>S: Comprueba token, rol, empresa activa,<br/>módulo de ventas y límites del pedido
  alt No pasa una comprobación
    S-->>A: 401, 403 o 400 · no se escribe nada
  else Pasa las comprobaciones
    S->>F: Abre una transacción y lee existencias,<br/>precio de lista y política de la empresa
    alt Falta stock en alguna línea
      S-->>A: 409 stock insuficiente<br/>no se registra ninguna línea
    else Precio fuera del rango permitido
      S-->>A: 422 con el rango permitido<br/>no se registra ninguna línea
    else La operación ya estaba registrada
      S-->>A: Devuelve la venta original<br/>sin descontar otra vez
    else Mismo identificador con otros datos
      S-->>A: 409 operación distinta
    else Todo correcto
      S->>F: Escribe las ventas, sus movimientos<br/>y la auditoría, y descuenta el inventario una vez
      S-->>A: Venta registrada<br/>número interno FAC-
    end
  end
  A-->>V: Recibo o comprobante de venta imprimible<br/>documento interno, no fiscal
```

El navegador no puede escribir ventas ni descontar inventario por su cuenta: las reglas se lo niegan al rol
Ventas. Límites por pedido: 100 líneas y 64 KB.

El servidor aplica la política de precios de la empresa. El rol Ventas cobra entre el precio mínimo (precio
de lista menos el descuento máximo que fija Administración en Configuración) y el precio de lista, ambos
inclusive; sin política guardada, solo el precio de lista. Administración puede registrar un precio fuera
de ese rango, a precio cero o de un producto sin precio de lista únicamente si indica el motivo, que queda
guardado en la venta y en la auditoría junto con quién lo autorizó. Detalle en
[docs/VENTAS_SERVIDOR.md](docs/VENTAS_SERVIDOR.md).

### 3. De la orden de compra al stock, y la alerta de stock crítico

```mermaid
flowchart TD
  c1(["Compras crea la orden de compra<br/>proveedor, productos, ITBIS y total"])
  c2["Orden pendiente"]
  c3["Logística abre la recepción<br/>escanea QR o código de barras,<br/>anota cantidad, serie y lote"]
  c4["Foto de la recepción<br/>subida firmada a Cloudinary"]
  d1{"¿Se recibió todo<br/>lo ordenado?"}
  c5["Orden parcial<br/>se puede volver a recibir"]
  c6["Orden recibida"]
  c7(["Entrada de stock y movimiento en el historial<br/>solo por lo recibido en esta recepción"])

  i1["El inventario cambia<br/>por una venta, un ajuste o un conteo"]
  d2{"¿Stock menor o igual<br/>al mínimo del producto?"}
  ok1(["Sin aviso"])
  n1["Aviso en el navegador<br/>si el usuario lo activó en Configuración"]
  n2["Aviso push a los demás dispositivos<br/>del equipo que ve ese módulo"]

  c1 --> c2 --> c3 --> c4 --> d1
  d1 -->|no| c5 --> c7
  d1 -->|sí| c6 --> c7
  c5 -.->|"nueva recepción"| c3
  c7 --> i1 --> d2
  d2 -->|no| ok1
  d2 -->|sí| n1 --> n2

  classDef inicio fill:#dbeafe,stroke:#1d4ed8,color:#0b1f4d
  classDef resultado fill:#e6f4ea,stroke:#1e7b34,color:#0b2e13
  classDef config fill:#fff4d6,stroke:#9a6700,color:#3d2a00
  class c1 inicio
  class c6,c7,ok1 resultado
  class c4,n2 config
```

La foto necesita las credenciales de Cloudinary y el aviso push necesita la clave web de Cloud Messaging y la
cuenta de servicio. Sin ellas, la recepción y el aviso en el navegador siguen funcionando.

La recepción y el ajuste de stock los guarda el servidor en una sola operación: existencias, movimientos,
orden y auditoría quedan todos escritos o no se escribe nada, y repetir la misma operación no vuelve a sumar.
No se puede recibir más de lo pendiente ni volver a recibir una orden cerrada. El alta y la edición de
productos, la importación CSV, el conteo físico y el ajuste de insumos también escriben existencias y
movimientos juntos. Detalle en [docs/INVENTARIO_ATOMICO.md](docs/INVENTARIO_ATOMICO.md) y
[docs/INVENTARIO_ESCRITURAS.md](docs/INVENTARIO_ESCRITURAS.md).

### 4. Producción con costo real

```mermaid
flowchart TD
  p1(["Administración registra una producción<br/>producto, unidades, insumos usados,<br/>mano de obra y otros costos"])
  d1{"¿Alcanzan todos<br/>los insumos?"}
  x1["Stock insuficiente de un insumo<br/>no se cambia nada"]
  p2["Una sola transacción<br/>descuenta los insumos y suma el producto"]
  p3["Costo unitario real =<br/>insumos + mano de obra + otros costos<br/>entre las unidades producidas"]
  r1(["Producto con stock y costo actualizados<br/>historial de precios, registro de producción<br/>y movimientos de cada insumo"])

  p1 --> d1
  d1 -->|no| x1
  d1 -->|sí| p2 --> p3 --> r1

  classDef inicio fill:#dbeafe,stroke:#1d4ed8,color:#0b1f4d
  classDef resultado fill:#e6f4ea,stroke:#1e7b34,color:#0b2e13
  classDef bloqueo fill:#fdecea,stroke:#b3261e,color:#410e0b
  class p1 inicio
  class r1 resultado
  class x1 bloqueo
```

No hay receta fija: cada producción anota lo que realmente se usó. Los insumos se reponen con órdenes de
compra de tipo insumo, que entran por el mismo flujo de recepción.

### 5. Catálogo público, solicitud y aviso por WhatsApp

```mermaid
flowchart TD
  v1(["Visitante abre el catálogo público<br/>/c/nombre-de-la-empresa"])
  v2["Elige productos y envía la solicitud<br/>nombre, teléfono y consentimiento"]
  d1{"¿Datos válidos?<br/>teléfono internacional,<br/>filtro contra envíos automáticos"}
  x1["Solicitud rechazada"]
  s1["Se guarda la solicitud de cotización<br/>sin duplicados"]
  s2(["El equipo la ve en Solicitudes<br/>Administración la convierte en venta<br/>en el servidor, con la política de precios"])
  d2{"¿Hay consentimiento, número<br/>y el envío está activado?"}
  m1["Contacto manual<br/>enlace de WhatsApp que abre el vendedor"]
  w1["Aviso automático por WhatsApp Cloud API<br/>con plantilla aprobada"]
  w2["Reintentos por tarea diaria o QStash<br/>y estados recibidos por webhook"]

  v1 --> v2 --> d1
  d1 -->|no| x1
  d1 -->|sí| s1 --> s2
  s1 --> d2
  d2 -->|"no · situación actual"| m1
  d2 -->|sí| w1 --> w2

  classDef inicio fill:#dbeafe,stroke:#1d4ed8,color:#0b1f4d
  classDef resultado fill:#e6f4ea,stroke:#1e7b34,color:#0b2e13
  classDef bloqueo fill:#fdecea,stroke:#b3261e,color:#410e0b
  classDef pendiente fill:#e5e7eb,stroke:#6b7280,color:#1f2937
  class v1 inicio
  class s1,s2,m1 resultado
  class x1 bloqueo
  class w1,w2 pendiente
```

El catálogo es un módulo opcional que se activa por empresa. El aviso automático está implementado, pero **no
envía nada** mientras `WHATSAPP_SENDING_ENABLED` no valga exactamente `true`; hoy no hay un número emisor de
producción. Ver [WHATSAPP_SETUP.md](WHATSAPP_SETUP.md) y [PRODUCCION_WHATSAPP.md](PRODUCCION_WHATSAPP.md).

Convertir una solicitud en venta lo hace el servidor en una sola operación y solo Administración. Se evalúa
el precio efectivo después del descuento del catálogo y la venta guarda el importe neto, de modo que el
recibo, los reportes, el cierre de caja y las cuentas por cobrar coinciden con lo que paga el cliente.
Repetir la conversión devuelve la venta que ya existe.

### 6. Reporte mensual por correo

```mermaid
flowchart TD
  t1(["Cron de Vercel<br/>día 1 de cada mes"])
  d1{"¿Trae CRON_SECRET válido?"}
  x1["401 · no se ejecuta"]
  d2{"¿MONTHLY_REPORTS_ENABLED<br/>vale true?"}
  s1["Omitido · no se envía nada"]
  d3{"¿Hay RESEND_API_KEY?"}
  x2["Error de configuración"]
  r1(["Correo con el resumen del mes<br/>a los administradores de cada empresa activa"])
  u1(["Un administrador pide<br/>un reporte de prueba en Configuración"])
  d4{"¿MONTHLY_REPORTS_ENABLED vale true<br/>y hay RESEND_API_KEY?"}
  x3["No se envía nada<br/>la respuesta indica el motivo"]
  r2(["Correo con el mes en curso<br/>a su propia dirección"])

  t1 --> d1
  d1 -->|no| x1
  d1 -->|sí| d2
  d2 -->|no| s1
  d2 -->|sí| d3
  d3 -->|no| x2
  d3 -->|sí| r1
  u1 --> d4
  d4 -->|no| x3
  d4 -->|sí| r2

  classDef inicio fill:#dbeafe,stroke:#1d4ed8,color:#0b1f4d
  classDef resultado fill:#e6f4ea,stroke:#1e7b34,color:#0b2e13
  classDef bloqueo fill:#fdecea,stroke:#b3261e,color:#410e0b
  classDef config fill:#fff4d6,stroke:#9a6700,color:#3d2a00
  class t1,u1 inicio
  class r1,r2 resultado
  class x1,x2,x3 bloqueo
  class s1 config
```

## Estado de las funciones

| Función | Estado | Qué falta o de qué depende |
|---|---|---|
| Ventas, caja, cuentas por cobrar, clientes | Disponible | — |
| Inventario, compras, recepciones, proveedores | Disponible | Fotos: credenciales de Cloudinary |
| Insumos y producción | Disponible | Solo administración |
| Rutas y rentabilidad | Disponible | El mapa usa teselas de OpenStreetMap |
| Acceso cerrado y panel de operador | Disponible | El operador se designa fuera de la aplicación |
| Catálogo público y solicitudes | Disponible, opcional | Se activa por empresa |
| Aviso de stock crítico en el navegador | Disponible | Lo activa cada usuario en Configuración |
| Aviso push entre dispositivos | Depende de configuración | Clave web de Cloud Messaging y cuenta de servicio |
| Reporte mensual por correo | Depende de configuración | `RESEND_API_KEY`, `CRON_SECRET` y `MONTHLY_REPORTS_ENABLED=true` |
| Aviso automático por WhatsApp | Implementado, **apagado** | Número emisor de producción y `WHATSAPP_SENDING_ENABLED=true` |
| Facturación electrónica (e-CF de la DGII) | **Pendiente** | La pantalla indica «Módulo en construcción»; falta cuenta del proveedor Alanube e inscripción como emisor |
| Recibos y comprobantes de venta | Disponible | Son documentos internos: **no son comprobantes fiscales** |
| Planes de pago con Stripe | **Retirado** | La interfaz no los ofrece y el webhook responde 410 |
| Firebase Storage | No se usa | Las fotos van a Cloudinary |

Los «PDF» de órdenes, recibos e informes se generan con la impresión del navegador.

## Ejecutarla en local

Requisitos: **Node.js 18.17 o superior** (lo exige Next.js 14; el repositorio no fija una versión) y un
proyecto de Firebase con Authentication (correo y Google) y Firestore. Las pruebas de integración usan el
emulador de Firebase, que necesita Java 21 o superior.

```bash
git clone https://github.com/umberto022/logianalytics-pro-v2.git
cd logianalytics-pro-v2
npm install
cp .env.local.example .env.local
npm run dev
```

Complete `.env.local` antes de arrancar (ver la sección siguiente) y abra <http://localhost:3000>.

- Con solo las seis variables web de Firebase la aplicación abre y permite iniciar sesión, pero las rutas del
  servidor fallan hasta definir `FIREBASE_SERVICE_ACCOUNT_JSON`.
- Para trabajar sin tocar un proyecto real, arranque los emuladores con `npm run sandbox:emulators` y defina
  `NEXT_PUBLIC_USE_FIREBASE_EMULATOR=1`.
- Una vista previa conectada al Firebase de producción modifica datos reales: use un proyecto de prueba.

Guía detallada de Firebase, Vercel y reglas: [SETUP.md](SETUP.md).

## Variables de entorno

Los valores de esta tabla son **ficticios**. Los reales se definen en `.env.local` (que no se sube al
repositorio) y en el panel de Vercel. Las variables `NEXT_PUBLIC_*` llegan al navegador; las demás solo
existen en el servidor.

| Variable | Para qué | Ejemplo ficticio | ¿Obligatoria? |
|---|---|---|---|
| `NEXT_PUBLIC_FIREBASE_API_KEY` | Configuración web de Firebase | `clave-web-ficticia` | Sí |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | Dominio de autenticación | `mi-proyecto-demo.firebaseapp.com` | Sí |
| `NEXT_PUBLIC_FIREBASE_PROJECT_ID` | Identificador del proyecto | `mi-proyecto-demo` | Sí |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | Parte de la configuración web | `mi-proyecto-demo.appspot.com` | Sí |
| `NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID` | Parte de la configuración web | `000000000000` | Sí |
| `NEXT_PUBLIC_FIREBASE_APP_ID` | Parte de la configuración web | `1:000000000000:web:0000000000000000` | Sí |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Cuenta de servicio para las rutas del servidor | JSON de la cuenta de servicio, en una sola línea | Sí, para `/api` |
| `NEXT_PUBLIC_FIREBASE_VAPID_KEY` | Avisos push | `BEjemploClaveVapidFicticia000` | Opcional |
| `NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME` | Nube de Cloudinary | `mi-nube-demo` | Para fotos |
| `CLOUDINARY_API_KEY` | Firma de subidas | `000000000000000` | Para fotos |
| `CLOUDINARY_API_SECRET` | Firma de subidas | `secreto-ficticio` | Para fotos |
| `CRON_SECRET` | Autoriza las tareas programadas (16 caracteres o más) | `cambie-este-secreto-de-ejemplo` | Para cron |
| `RESEND_API_KEY` | Envío del reporte por correo | `re_ejemplo_ficticio` | Para reportes |
| `REPORT_FROM_EMAIL` | Remitente del reporte | `reportes@ejemplo.com` | Opcional |
| `MONTHLY_REPORTS_ENABLED` | Activa el reporte mensual, programado y de prueba | `false` | Opcional |
| `APP_BASE_URL` | Dirección pública para enlaces y reintentos | `https://mi-app.ejemplo.com` | Para WhatsApp |
| `WHATSAPP_SENDING_ENABLED` | Interruptor del envío automático | `false` | Opcional |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_ACCOUNT_ID` | Cuenta de WhatsApp Cloud API | valores de la cuenta de Meta | Para WhatsApp |
| `WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | Verificación del webhook | valores propios | Para WhatsApp |
| `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANG`, `WHATSAPP_API_VERSION` | Plantilla y versión de la API | `nueva_solicitud`, `es`, `v23.0` | Para WhatsApp |
| `WHATSAPP_SEND_NOT_BEFORE`, `WHATSAPP_JOB_MAX_AGE_MINUTES` | Ventana de envío y caducidad de avisos | ver `WHATSAPP_SETUP.md` | Opcional |
| `QSTASH_TOKEN`, `QSTASH_URL`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` | Reintentos con QStash | valores de Upstash | Opcional |
| `ALANUBE_API_KEY`, `ALANUBE_ENV` | Facturación electrónica | `clave-ficticia`, `sandbox` | Pendiente |
| `NEXT_PUBLIC_USE_FIREBASE_EMULATOR` | Usar los emuladores locales | `1` | Solo en local |

[.env.local.example](.env.local.example) trae la plantilla completa, agrupada y con valores ficticios. Las
variables de Stripe no hacen falta: los planes de pago están retirados y su webhook está desactivado.

## Pruebas

```bash
npm test                  # pruebas unitarias y de componentes
npm run test:rules        # reglas de Firestore contra el emulador
npx vitest run --config vitest.integration.config.ts --no-file-parallelism   # integración, en serie
npm run build             # compilación
```

Las pruebas de reglas y de integración necesitan el emulador en marcha
(`firebase emulators:start --only firestore,auth --project demo-logianalytics-test`, con Java 21 o superior)
y solo usan datos ficticios. La integración se ejecuta en serie porque varios archivos limpian el mismo
emulador. `npm run lint` todavía no está configurado. Más detalle en [SETUP.md](SETUP.md#4-pruebas).

## Publicación

- **Aplicación.** El proyecto de Vercel está conectado a este repositorio: cada rama o pull request genera
  una vista previa. Al integrar en `master`, Vercel puede generar por sí solo el despliegue de producción,
  pero el proyecto tiene configurado un paso que a veces omite ese build: no dé por hecho ni que se publicó
  ni que no. Compruebe en Vercel qué pasó y, si hace falta, publique a mano con `npm run deploy:prod` o con
  el procedimiento de publicar sin mover el dominio y promover después que describe
  [docs/VENTAS_SERVIDOR.md](docs/VENTAS_SERVIDOR.md). Antes de publicar, anote el despliegue activo para
  poder volver a él. Los cambios se proponen por pull request.
- **Reglas de Firestore.** Se publican aparte, con `npx firebase-tools deploy --only firestore:rules,firestore:indexes`.
  Publicar la aplicación no publica las reglas, ni al revés.
- **Tareas programadas.** `vercel.json` define el reporte mensual y el procesamiento diario de avisos; solo
  se ejecutan en producción.

Pasos completos, reversión y precauciones: [SETUP.md](SETUP.md).

## Documentación

- [SETUP.md](SETUP.md): proyecto de Firebase, variables, emuladores y pruebas, despliegue en Vercel, reversión y reglas.
- [docs/VENTAS_SERVIDOR.md](docs/VENTAS_SERVIDOR.md): registro de ventas en el servidor, límites, reglas y documentos comerciales.
- [WHATSAPP_SETUP.md](WHATSAPP_SETUP.md): estado y funcionamiento del aviso por WhatsApp, plantilla, webhook y entorno de pruebas.
- [PRODUCCION_WHATSAPP.md](PRODUCCION_WHATSAPP.md): pasos para activar un número propio en producción.
- [.env.local.example](.env.local.example): plantilla de variables de entorno.
