# LogiAnalytics Pro V2 — Configuración y publicación

Guía para preparar el proyecto, ejecutarlo en local, probarlo y publicarlo. La visión general, la
arquitectura y los flujos están en [README.md](README.md).

## Componentes

| Componente | Uso |
|---|---|
| Next.js 14 (App Router) + TypeScript + Tailwind CSS | Aplicación web y rutas `/api` |
| Firebase Authentication | Acceso con correo y contraseña o con Google |
| Firestore | Datos de cada empresa y reglas de acceso |
| Vercel | Publicación, rutas del servidor y tareas programadas (`vercel.json`) |
| Cloudinary | Fotos de productos, recepciones, perfiles y logos (opcional) |
| Resend | Reporte mensual por correo (opcional) |
| WhatsApp Cloud API y QStash | Aviso de nuevas solicitudes del catálogo (opcional, apagado por defecto) |

Firebase Storage no se usa: las fotos van a Cloudinary.

## 1. Crear el proyecto de Firebase

1. En <https://console.firebase.google.com> cree un proyecto.
2. **Authentication** → Método de acceso → active *Correo electrónico/contraseña* y *Google*.
3. **Firestore Database** → cree la base en modo producción.
4. **Configuración del proyecto** → *Tus apps* → agregue una app web y copie su configuración.
5. **Configuración del proyecto** → *Cuentas de servicio* → genere una clave privada. Ese JSON es un
   secreto: no lo suba al repositorio ni lo comparta.

Use un proyecto de Firebase distinto para pruebas. Una copia local o una vista previa conectada al
proyecto de producción modifica datos reales.

## 2. Variables de entorno

```bash
cp .env.local.example .env.local
```

[.env.local.example](.env.local.example) lista todas las variables, agrupadas y con valores
ficticios. La tabla del [README](README.md#variables-de-entorno) explica para qué sirve cada una.

| Para | Variables mínimas |
|---|---|
| Abrir la aplicación e iniciar sesión | Las seis `NEXT_PUBLIC_FIREBASE_*` de la app web |
| Rutas del servidor (ventas, política de precios, conversión de solicitudes, equipo, operador) | `FIREBASE_SERVICE_ACCOUNT_JSON` |
| Fotos | `NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` |
| Tareas programadas | `CRON_SECRET` |
| Reporte mensual | `RESEND_API_KEY`, `CRON_SECRET` y `MONTHLY_REPORTS_ENABLED=true` |
| Aviso por WhatsApp | Las `WHATSAPP_*`, `APP_BASE_URL` y `WHATSAPP_SENDING_ENABLED=true` (ver [WHATSAPP_SETUP.md](WHATSAPP_SETUP.md)) |

Reglas:

- Las variables `NEXT_PUBLIC_*` llegan al navegador. Un secreto nunca lleva ese prefijo.
- Los interruptores (`MONTHLY_REPORTS_ENABLED`, `WHATSAPP_SENDING_ENABLED`) solo se activan con el
  valor exacto `true`. Vacíos o ausentes, no se envía nada aunque haya credenciales.
- En Vercel las variables se definen por entorno (Production y Preview) en el panel del proyecto.

## 3. Ejecutar en local

Requisitos: Node.js 18.17 o superior.

```bash
npm install
npm run dev
```

Abra <http://localhost:3000>.

### Con emuladores, sin tocar un proyecto real

Los emuladores de Firebase necesitan **Java 21 o superior** y la CLI de Firebase
(`npm install -g firebase-tools`, o `npx firebase-tools`).

```bash
npm run sandbox:emulators
```

Para que la aplicación los use, defina en `.env.local` las variables del bloque «Solo desarrollo local
con emuladores» de la plantilla. No las defina en Vercel.

## 4. Pruebas

```bash
npm test                                           # unitarias y de componentes
firebase emulators:start --only firestore,auth --project demo-logianalytics-test   # en otra terminal
npm run test:rules                                 # reglas de Firestore, contra el emulador
npx vitest run --config vitest.integration.config.ts --no-file-parallelism   # integración, en serie
npm run build                                      # compilación
```

- Las pruebas de integración y de reglas necesitan el emulador en marcha (Firestore en el puerto 8080
  y Authentication en el 9099).
- La integración se ejecuta **en serie**: varios archivos limpian el mismo emulador y en paralelo se
  pisan entre sí.
- Las pruebas solo usan datos ficticios y el proyecto `demo-logianalytics-test`, que no existe fuera
  del emulador.
- `npm run lint` todavía no está configurado: al ejecutarlo, Next.js abre su asistente interactivo.

## 5. Publicar en Vercel

La aplicación necesita servidor para las rutas `/api`, los webhooks y las tareas programadas. Vercel
publica la aplicación; Firebase mantiene la autenticación, los datos y las reglas. No publique la
carpeta `out`: puede contener una exportación antigua y no ejecuta las rutas del servidor.

### Preparación (una vez por equipo)

Desde la raíz del proyecto:

```powershell
npx vercel login
npx vercel link --project logianalytics-pro-v2
```

Seleccione el equipo propietario del proyecto existente y compruebe que la carpeta `.vercel`
corresponde a `logianalytics-pro-v2` antes de publicar, para no crear un proyecto nuevo por accidente.

En Vercel, compruebe el framework **Next.js**, el comando de build `npm run build` y el directorio de
salida predeterminado del framework (no `out`).

### Vista previa y producción

El proyecto de Vercel está conectado al repositorio:

- Cada rama y cada pull request generan una **vista previa**.
- Al integrar en `master`, Vercel puede generar por sí solo el despliegue de **producción**. El
  proyecto tiene configurado un paso que a veces omite ese build, así que el resultado no está
  garantizado en ningún sentido: **compruebe siempre en Vercel qué pasó antes de publicar a mano**.

Antes de publicar, anote el despliegue que está activo para poder volver a él:

```powershell
npx vercel ls logianalytics-pro-v2 --prod
npx vercel inspect logianalytics-pro-v2.vercel.app
```

Publicación manual, cuando haga falta:

```powershell
# Vista previa; no cambia el dominio de producción.
npm run deploy

# Producción, únicamente al decidir liberar los cambios.
npm run deploy:prod
```

Vercel ejecuta el build remoto; no hace falta compilar dos veces. Después de publicar, compruebe que
el despliegue activo corresponde al commit esperado, que la aplicación carga y permite iniciar sesión,
y las rutas del servidor que cambiaron. Las tareas programadas de `vercel.json` solo se ejecutan en
producción.

Para volver a un despliegue anterior:

```powershell
npx vercel rollback <url-del-despliegue-anterior>
```

La reversión de la aplicación no revierte datos, reglas ni cambios externos. Después de una
reversión, Vercel deja de asignar el dominio automáticamente: revise la liberación siguiente y use
`npx vercel promote` cuando corresponda.

### Reglas de Firestore (publicación independiente)

Publicar la aplicación no publica las reglas, ni al revés. Solo cuando se hayan modificado y validado
las reglas o los índices:

```powershell
npx firebase-tools login
npx firebase-tools use TU_PROJECT_ID
npx firebase-tools deploy --only firestore:rules,firestore:indexes
```

Si un cambio necesita código y reglas a la vez, decida el orden antes de publicar para que ninguna
pantalla quede sin acceso entre un paso y el otro. Con las reglas actuales el orden es: primero el
código, comprobar el acceso, después las reglas; para revertir, primero las reglas y después el
código. Antes de publicar reglas, guarde una copia de las que están activas.

## 6. Estructura de Firestore

Los datos de una empresa se agrupan por su identificador (`workspaceId`), que es el del usuario
dueño y que comparten todos sus empleados.

```
users/{uid}                                   → perfil: rol, empresa (workspaceId) y estado
companies/{companyId}                         → datos fiscales y de identidad de la empresa
inventory/{workspaceId}/items/{id}            → productos
inventoryMovements/{workspaceId}/records/{id} → movimientos de stock
sales/{workspaceId}/records/{id}              → ventas (las escribe el servidor)
salesPolicy/{workspaceId}                     → política de precios (solo por el servidor)
purchaseOrders/{workspaceId}/orders/{id}      → órdenes de compra
customers/{workspaceId}/records/{id}          → clientes
users/{workspaceId}/suppliers | routes | rawMaterials | rawMaterialMovements | productionRecords
caja/{workspaceId}/sessions/{id}              → aperturas y cierres de caja
conteos/{workspaceId}/records/{id}            → conteos de inventario
auditLog/{workspaceId}/events/{id}            → auditoría de actividad
catalogSettings/{workspaceId}                 → configuración del catálogo público
catalogQuotes/{workspaceId}/records/{id}      → solicitudes del catálogo
whatsappNotifications/{workspaceId}/jobs/{id} → avisos por WhatsApp y sus eventos
electronicInvoices/{workspaceId}/records/{id} → facturación electrónica (pendiente)
feedback/{uid}/reports/{id}                   → comentarios enviados desde la aplicación
```

Roles: `admin`, `ventas`, `compras` y `logistica`. Las reglas (`firestore.rules`) exigen empresa
activa y rol con permiso. Las colecciones que no tienen regla solo son accesibles desde el servidor.

## Documentos relacionados

- [README.md](README.md): arquitectura, flujos y estado de las funciones.
- [docs/VENTAS_SERVIDOR.md](docs/VENTAS_SERVIDOR.md): registro de ventas y política de precios en el servidor.
- [WHATSAPP_SETUP.md](WHATSAPP_SETUP.md) y [PRODUCCION_WHATSAPP.md](PRODUCCION_WHATSAPP.md): aviso por WhatsApp.
