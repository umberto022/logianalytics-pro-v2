# Registro de ventas en el servidor

Resumen técnico de cómo se registran las ventas y de los documentos comerciales que genera la
aplicación. No incluye datos de clientes ni credenciales.

## Qué hace

`POST /api/ventas/registrar` registra una venta normal (varias líneas) o una venta rápida
(un producto). El navegador no escribe inventario, movimientos ni ventas nuevas: las reglas de
Firestore se lo niegan al rol Ventas y la escritura la hace el servidor con el Admin SDK.

Una sola transacción:

1. Lee y valida las existencias (sumando lo pedido por producto).
2. Crea una línea de venta y un movimiento `sale` por línea.
3. Descuenta el inventario una vez por producto.

Si falta stock en cualquier línea, no se escribe nada.

## Autorización

La ruta exige un Firebase ID token y toma todo lo demás del servidor:

- Rol `admin` o `ventas`, leído de `users/{uid}`.
- Empresa (`workspaceId`) del perfil; si el cuerpo trae otra distinta, se rechaza (403).
- Empresa activa (`workspaceStatus`) y módulo Ventas no desactivado (`disabledModules`).

Los errores internos se registran en el log del servidor; al cliente solo le llega un mensaje
genérico. Los errores de negocio (stock insuficiente, operación repetida con otros datos) sí
muestran su texto.

## Idempotencia

Cada venta lleva un `operationId` estable que crea la pantalla y conserva mientras el guardado
falla o se reintenta. Los ids de los documentos se derivan de él (`<op>_<n>` para ventas,
`<op>_m<n>` para movimientos) y cuelgan de la empresa, de modo que:

- Reintentar la misma operación devuelve la venta ya creada sin descontar otra vez.
- Reusar el `operationId` con datos distintos se rechaza (409, `operation_mismatch`).
- Dos ventas legítimas iguales con `operationId` distintos se registran las dos.
- No se deduce nada por cliente, importe o productos. Dos pestañas generan operaciones
  independientes.

## Límites (`SALE_LIMITS` en `src/lib/salesShared.ts`)

| Concepto | Límite |
|---|---|
| Líneas por venta | 100 (hasta 300 escrituras, bajo las 500 de un commit) |
| Cantidad por línea | entera, 1 a 1.000.000 |
| Precio unitario | 0 a 1.000.000.000 |
| Cuerpo de la petición | 64 KB |

El cliente avisa antes de enviar; el servidor responde 400 (datos inválidos) o 413 (demasiado
grande).

## Reglas de Firestore

`firestore.rules` mantiene inventario y movimientos como antes (escriben Admin y Logística).
Sobre las ventas, el rol Ventas solo lee y puede cambiar `paymentStatus`/`updatedAt` de una
venta existente; no crea ni borra. Las ventas nuevas las crea el servidor o Admin.

## Documentos comerciales (no fiscales)

Los recibos y las cotizaciones impresos son documentos comerciales internos, rotulados como
no fiscales en pantalla y en la salida impresa:

- Recibo / comprobante de venta: numeración interna `VTA-AAMMDD-XXXX`, distinta de un NCF/e-NCF.
  Se titula "Recibo" solo si la venta está pagada; si queda saldo, "Comprobante de venta" con el
  saldo pendiente a la vista; si la venta no tiene estado de pago registrado, lo indica.
- Cotización: se imprime a partir de una solicitud existente (`COT-<ref>-R<revisión>`), con la
  fecha de creación de la solicitud rotulada como tal.
- El sistema no fabrica NCF: solo se muestra el que una persona escribió, marcado como no
  verificado.

## Pruebas

- `tests/integration/ventas-sale.integration.test.ts` (emulador de Firestore y Auth, requiere
  Java 21 o superior): venta normal y rápida por Ventas, acceso directo denegado, otra empresa,
  sesión y rol, reintento, competencia por stock, líneas sin stock sin escrituras parciales y
  operación repetida con otros datos. Ejecutar solo, sin otros archivos de integración en
  paralelo (comparten emulador).
- `npm run test:rules` para las reglas.

## Publicación y recuperación

1. Publicar primero el código sin mover el dominio (`vercel deploy --prod --skip-domain`),
   comprobarlo y promoverlo (`vercel promote`).
2. Después las reglas: `firebase deploy --only firestore:rules`.
3. Código nuevo con reglas anteriores funciona; código anterior con reglas nuevas funciona para
   Admin y deja a Ventas sin poder vender. Por eso el orden es código y luego reglas.
4. Recuperación: `vercel rollback` para el código; para las reglas, redesplegar el
   `firestore.rules` de la revisión anterior.

La variable `FIREBASE_SERVICE_ACCOUNT_JSON` debe existir en el entorno de producción de Vercel;
las vistas previas no la tienen y no pueden ejercitar esta ruta.
