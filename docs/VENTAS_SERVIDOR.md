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

## Precio de venta

El precio unitario que envía la pantalla es una propuesta. Quien decide es la transacción, con
dos datos que lee ella misma: el precio de lista del producto (`salePrice` en Inventario) y la
política de la empresa (`salesPolicy/{empresa}`). La regla es la misma en la venta normal y en la
rápida (`src/lib/salePricing.ts`):

| Quién | Qué puede |
|---|---|
| Ventas | Cobrar dentro de un rango cerrado: desde el precio mínimo (precio de lista menos el descuento máximo de la empresa) hasta el precio de lista, ambos inclusive. Si la empresa no ha guardado una política, el descuento máximo es 0 % y solo puede cobrar el precio de lista |
| Administración | Cualquier precio dentro del rango, sin más. Fuera del rango (más bajo, más alto o cero) solo indicando el motivo, de al menos 5 caracteres: queda marcado en la venta con el motivo y quién lo autorizó |
| Precio cero | Siempre cuenta como fuera del rango, aunque el descuento máximo sea del 100 %: queda reservado a Administración, con motivo |
| Producto sin precio de lista | No tiene rango: Ventas no puede venderlo y Administración necesita indicar el motivo |

- Los dos límites se calculan en centavos. Con lista 100.00 y 10 %: 90.00 y 100.00 se aceptan;
  89.99 y 100.01 se rechazan. El mínimo se redondea hacia arriba.
- El motivo no amplía el rango de Ventas: solo sirve a Administración.
- Si algún precio no cumple, la ruta responde 422 `price_not_allowed` y no escribe nada: ni
  ventas, ni movimientos, ni inventario, ni auditoría. El mensaje dice cómo corregirlo con el
  precio de lista y el rango permitido; el costo nunca va en la respuesta.
- Cada línea guarda `listPrice`, `unitPrice` (el aplicado), `discountPct`, `priceMaxDiscountPct`
  (el límite vigente al vender), `priceOverride` y `registeredBy` (uid, nombre y rol, tomados del
  token y del perfil). Si el precio quedó fuera del rango, además `priceReason` (el motivo) y
  `priceAuthorizedBy` (quién lo autorizó). Las ventas anteriores no tienen estos campos y
  conservan sus importes.
- Cada venta deja un evento `sale_register` en el registro de auditoría, con id fijo por
  operación: un reintento no lo repite.

### Política de la empresa · `/api/ventas/politica`

- `GET`: Admin o Ventas. Devuelve el descuento máximo vigente y si está configurado.
- `PUT { maxDiscountPct }`: solo Admin, de 0 a 100 con dos decimales. Deja un evento
  `sales_policy_update` en la auditoría.
- El navegador no lee ni escribe `salesPolicy` en Firestore: no hay regla que lo permita, así
  que no hace falta publicar reglas nuevas. Se configura en Configuración → Política de precios
  de venta.

### Solicitudes del catálogo convertidas en venta

Convertir una solicitud (`/api/catalogo/solicitudes/convertir`) también registra una venta
definitiva: crea las líneas y sus movimientos, descuenta el inventario y marca la solicitud como
convertida. Lo hace el servidor en una sola transacción, con el mismo control:

- Solo Administración, con el módulo de catálogo habilitado. Ventas recibe 403.
- El precio que se contrasta con el rango es el efectivo de cada línea, ya con el descuento del
  catálogo. Si queda fuera del rango, Administración debe indicar el motivo para convertir; sin
  motivo responde 422 y no escribe nada. Con motivo queda marcado (`priceOverride`,
  `priceReason`, `priceAuthorizedBy`), con `catalogDiscountPct`.
- La línea guarda el precio neto (con el descuento del catálogo) como `unitPrice` y como ingreso
  (`totalRevenue`), y el precio de la solicitud en `grossUnitPrice`. Así el recibo, los reportes
  y el cierre de caja muestran lo que paga el cliente; la suma de las líneas es el total de
  productos de la solicitud. Las ventas del catálogo anteriores conservan sus importes.
- El descuento de la solicitud se calcula sobre el subtotal y se reparte entre las líneas en
  centavos con reparto acumulado (`allocateDiscountCents` en `src/lib/businessDay.ts`): la suma
  es exactamente el descuento de la solicitud, no depende de qué línea sea la última y ninguna
  línea se desvía más de un centavo. Cada línea guarda su parte en `catalogDiscountCents`. El
  recibo usa el importe guardado de la línea, no cantidad × precio unitario redondeado. Si los
  importes guardados de la solicitud no cuadran con sus líneas, no se convierte.
- Queda `credito` si hay saldo (aparece en Cuentas por cobrar) o `pagado` si no (cuenta en el
  cierre de caja del día). No escribe sesiones de caja.
- Una repetición devuelve la venta existente: los ids salen del id de la solicitud, así que no
  puede duplicar venta, movimiento, descuento de stock ni evento de auditoría.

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
Sobre las ventas, el rol Ventas solo puede cambiar `paymentStatus`/`updatedAt` de una
venta existente; no crea ni borra. Las ventas nuevas las crea el servidor o Admin. La lectura
de inventario y ventas por perfil está en [COSTOS_POR_PERFIL.md](COSTOS_POR_PERFIL.md).

## Documentos comerciales (no fiscales)

Los recibos y las cotizaciones impresos son documentos comerciales internos, rotulados como
no fiscales en pantalla y en la salida impresa:

- Recibo / comprobante de venta: numeración interna `VTA-AAMMDD-XXXX`, distinta de un NCF/e-NCF.
  El día (`AAMMDD` y la fecha impresa) es el de la zona horaria de la empresa y lo calcula el
  servidor (`src/lib/businessDay.ts`): la zona sale de `timeZone` de la empresa si existe, si
  no de su país, si no `America/Santo_Domingo`. Una fecha elegida en el formulario es un día
  calendario y no se convierte de zona; un instante (conversión del catálogo) sí. La venta
  guarda ese día en `saleDay`. El día que envíe el navegador se ignora. Las ventas anteriores
  conservan su número guardado y muestran el día que se eligió al registrarlas.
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
  operación repetida con otros datos. Precio: datos guardados, rechazo sin cambios, permisos de
  la política, los dos límites del rango (90.00 y 100.00 sí; 89.99 y 100.01 no), la excepción de
  Administración con y sin motivo, precio cero y reintento sin duplicados. Ejecutar
  solo, sin otros archivos de integración en paralelo (comparten emulador).
- `src/lib/salePricing.test.ts`: la regla de precio aislada (`npm test`).
- `tests/integration/catalog-flow.integration.test.ts`: la conversión de una solicitud en el
  servidor (Ventas no convierte, sin motivo no convierte fuera del rango, datos de precio y de
  autorización guardados, repetición sin duplicados).
- Los archivos de integración comparten emulador y dos de ellos lo limpian al empezar:
  ejecutarlos en serie (`npx vitest run --config vitest.integration.config.ts --no-file-parallelism`).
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
