# Alta, edición, importación CSV, conteo físico y ajuste de insumos: todo o nada

Complementa `docs/INVENTARIO_ATOMICO.md` (ajuste de stock y recepción de órdenes, en servidor).
Estas cinco operaciones siguen escribiendo **desde el navegador**, con los mismos permisos de
`firestore.rules` que antes, pero cada una guarda existencias y movimientos en **una sola
transacción** del SDK cliente (`runTransaction`). O se guarda todo o no se guarda nada, y las
existencias se leen **dentro** de la transacción.

Invariante que se mantiene: **existencias finales = existencias previas + Σ movimientos**.

| Operación | Función | Quién (igual que antes) |
|---|---|---|
| Alta de producto | `addInventoryItem` (`src/lib/firestore/inventory.ts`) | Admin, Logística |
| Edición de producto | `updateInventoryItem` (ídem; la usan Inventario y Catálogo) | Admin, Logística |
| Importación CSV | `bulkAddInventory` (ídem) | Admin, Logística |
| Conteo físico | `submitConteo` (`src/lib/firestore/conteo.ts`) | Admin, Logística |
| Ajuste de insumos | `adjustRawMaterialStock` (`src/lib/firestore/rawMaterials.ts`) | Solo Admin |

No hay cambios en `firestore.rules`, ni rutas de servidor nuevas, ni índices, ni migración de datos.

## Qué hace cada una

**Alta** — una transacción escribe el producto y, si trae existencias, su movimiento
`<id del producto>_m0` ("Stock inicial"). Con `operationId`, el producto se crea con ese id: un
reintento encuentra el producto y no crea otro ni otro movimiento (tampoco pisa sus existencias).

**Edición** — una transacción lee el producto y escribe los campos y, si cambian las existencias,
el movimiento. Si llega `currentStock`, **fija** las existencias a ese valor y el movimiento
registra `valor − existencias leídas en la transacción`. Sin diferencia no hay movimiento, así que
repetir la misma edición no duplica nada (no necesita `operationId`). La pantalla de Inventario
solo envía `currentStock` si la persona lo cambió en el formulario: editar el nombre o el precio
ya no revierte una venta o un ajuste hechos mientras el formulario estaba abierto.

**Importación CSV** — se valida todo el archivo antes de escribir (una fila no válida = no se
importa nada). Después se guarda por lotes de `IMPORT_CHUNK` = **50 productos**; cada lote es una
transacción con sus productos (`<op>_p<fila>`) y el movimiento "Stock inicial (importación CSV)"
de cada uno que traiga existencias (`<op>_p<fila>_m0`). Si un lote falla, ese lote no deja nada,
los demás quedan completos y el resultado dice cuántos entraron (`imported`, `alreadyImported`,
`failed`, `total`, `errors`). Volver a importar el mismo archivo tras una falla conserva el
`operationId`: completa lo que faltó sin duplicar ni pisar los productos que ya entraron (aunque ya
se hayan vendido).

**Conteo físico** — una transacción lee los productos contados y escribe existencias, movimientos
(`<op>_c_<producto>`) y el registro del conteo (`conteos/{ws}/records/<op>`). Semántica:

- Para cada producto cuyo valor contado difiere del que mostraba la pantalla, el conteo **fija**
  las existencias al valor contado y el movimiento registra
  `contado − existencias leídas en la transacción`. Si mientras se contaba entró una venta o un
  ajuste, el movimiento absorbe esa diferencia y las existencias siguen conciliando.
- Los productos que la persona dejó igual que en pantalla **no se tocan** (como antes).
- Si otra operación ya dejó las existencias en lo contado, no se escribe movimiento.
- El registro guarda, para los productos ajustados, las existencias y la diferencia reales de la
  transacción (`systemQty`, `diff`), no las de la pantalla.
- Si un producto contado ya no existe, se rechaza el conteo entero.

**Ajuste de insumos** — una transacción lee el insumo y escribe existencias y movimiento
(`<op>_m0`) con el delta exacto. Una salida mayor que lo disponible **se rechaza** con un mensaje
que indica lo disponible (antes se recortaba a 0 y el movimiento guardaba el delta completo). El
mismo `operationId` repetido no se aplica dos veces; con datos distintos se rechaza.

## Reintentos

El navegador genera un `operationId` por operación y lo conserva mientras se reintenta con los
mismos datos (`operationIdFor`, `src/lib/stockShared.ts`); al terminar bien se descarta. Lo usan
alta, importación, conteo y ajuste de insumos. No hay documento de operación aparte: la
idempotencia sale de ids deterministas (producto, movimiento o registro del conteo) que la
transacción consulta antes de escribir.

## Operaciones simultáneas

Las transacciones del cliente son optimistas: si otra operación (del navegador o del servidor:
ventas, ajustes, recepciones) cambia un documento leído, la transacción se repite con los datos
nuevos (hasta 10 intentos). Dos operaciones a la vez se ordenan entre sí y el resultado concilia.

## Auditoría

Se registra desde el navegador, **después** de la transacción (como antes; si ese paso falla no
afecta a existencias ni movimientos), con los `action` de siempre:

- alta: `inventory_add`; edición: `inventory_update`;
- ajuste de insumos: `raw_material_update` (detalle "Ajuste de stock: …"). Antes usaba
  `raw_material_stock_adjust`, que queda reservado al servidor (recepción de órdenes de insumos);
- importación CSV y conteo físico no registran evento de auditoría (tampoco antes).

## Tope de accesos de las reglas

Las reglas consultan dos documentos por escritura (el perfil de quien opera y el de la empresa),
siempre los mismos en todo el commit. En el emulador un commit de 240 productos + 240 movimientos
(y una transacción con 240 lecturas y 480 escrituras) pasa sin toparse con el límite de accesos,
con Logística y con Admin; no se pudo reproducir el tope localmente. El lote de 50 productos
(50 lecturas y hasta 100 escrituras) se eligió con margen; el conteo va en una sola transacción
(1 lectura y hasta 2 escrituras por producto ajustado, más el registro).

## Datos anteriores a este cambio

- Los productos importados por CSV **antes** de este cambio no tienen movimiento inicial: sus
  existencias no concilian con sus movimientos desde el origen. No se migran datos.
- Los movimientos y conteos antiguos conservan sus ids aleatorios.

## Fuera de este cambio

`addRawMaterial` y `updateRawMaterial` (alta y edición de insumos) siguen escribiendo movimiento y
existencias en dos pasos.

## Pruebas

`tests/integration/inventario-escrituras.integration.test.ts` (emuladores de Firestore y Auth, SDK
cliente con las reglas reales, `npm run test:integration`): para cada operación, falla a mitad sin
cambios, reintentos, operaciones simultáneas (también contra el ajuste y la venta del servidor),
permisos y aislamiento entre empresas, e importación de 130 productos. La comprobación de
conciliación está en `tests/integration/conciliacion.ts`.
