# Reglas de órdenes de compra y de auditoría

Qué protegen las reglas de Firestore de `purchaseOrders` y `auditLog`, qué puede seguir haciendo
cada perfil desde el navegador y en qué orden publicar reglas y código.

Relacionado: `docs/INVENTARIO_ATOMICO.md` (recepción y ajuste de stock en el servidor) y
`docs/VENTAS_SERVIDOR.md`.

## 1. Órdenes de compra (`purchaseOrders/{empresa}/orders/{orden}`)

La recepción de una orden la hace el servidor (`/api/compras/recibir`, Admin SDK) en una sola
transacción: entrada de existencias, movimientos, la orden y la auditoría. Los campos que
describen la recepción **solo los escribe el servidor**:

| Campo | Quién lo escribe |
|---|---|
| `status` = `parcial` / `recibida` | servidor |
| `items[].qtyReceived` distinto de 0 | servidor |
| `receivedDate` | servidor |
| `receiptOperations.<operación>` | servidor |

Desde el navegador, para **cualquier** perfil (Administración incluida):

- **Crear**: la orden nace `pendiente`, con todas sus líneas en `qtyReceived: 0`, sin campos de
  recepción y solo con los campos del formulario. Las órdenes de insumos solo las crea
  Administración (igual que el resto del módulo de insumos).
- **Editar**: solo mientras la orden está `pendiente`. Se pueden cambiar proveedor, fecha
  esperada, nota, líneas y totales. El estado solo puede quedarse en `pendiente` o pasar a
  `cancelada`. No se pueden cambiar `orderNumber`, `createdAt` ni el tipo de orden.
- **Líneas**: si la edición cambia `items`, la orden no puede tener marcas de recepción y todas
  las líneas deben quedar con `qtyReceived: 0`.
- Una orden `parcial`, `recibida` o `cancelada` no se edita desde el navegador.
- **Eliminar**: solo Administración (sin cambios).

### Ediciones por perfil

| Acción | Admin | Compras | Logística | Ventas | Otra empresa |
|---|---|---|---|---|---|
| Leer órdenes | sí | sí | sí | no | no |
| Crear orden de productos | sí | sí | sí (*) | no | no |
| Crear orden de insumos | sí | no | no | no | no |
| Editar datos y líneas de una orden pendiente | sí | sí | sí (*) | no | no |
| Cancelar una orden pendiente | sí | sí | sí (*) | no | no |
| Eliminar | sí | no | no | no | no |
| Recibir (por el servidor) | sí | no | sí | no | no |

(*) Logística conserva en las reglas el mismo permiso de escritura que ya tenía, aunque hoy
ninguna pantalla suya crea o edita órdenes (solo recibe, y eso va por el servidor).

En pantalla, el selector "Estado" del formulario de edición ofrece solo `Pendiente` y `Cancelada`.

### Cómo se comprueban las líneas, y sus límites

Las reglas de Firestore no recorren listas. `items` se comprueba **posición por posición**
(`lineasSinRecepcion` en `firestore.rules`), en bloques de 20, y cada evaluación de reglas admite
un número limitado de expresiones. De ahí salen estos límites:

- **Máximo 100 líneas** en una orden creada o cuyas líneas se editan desde el navegador
  (`MAX_ORDER_LINES` en `src/lib/firestore/purchases.ts`; el formulario avisa antes de guardar).
  Con el esquema actual las reglas alcanzan a evaluar hasta 140 líneas en el emulador; 100 deja
  margen. Una orden existente con más de 100 líneas se puede seguir recibiendo, cancelando y
  editando en sus demás datos, y se puede reducir a 100 o menos; no se le pueden cambiar las
  líneas dejándola por encima de 100.
- **Cada línea debe traer `qtyReceived`** (en 0). El formulario y las precargas de "Reabastecer"
  ya lo envían así.
- La comprobación mira cómo **quedan** las líneas, no cómo estaban. Se apoya en que una orden
  `pendiente` y sin marcas de recepción no tiene unidades recibidas: es lo que garantizan el
  servidor (toda recepción deja la orden `parcial` o `recibida`) y estas mismas reglas. Una orden
  que por datos anteriores a estas reglas estuviera `pendiente` con unidades recibidas y sin
  marcas no queda cubierta por esa garantía; el flujo de la aplicación nunca dejó órdenes así.
- Las reglas no validan el contenido de cada línea más allá de `qtyReceived` (producto,
  cantidad pedida, costo): eso sigue siendo responsabilidad del formulario, y el servidor valida
  lo que recibe contra lo pendiente en el momento de recibir.

No hizo falta ningún campo auxiliar en la orden ni cambios en `src/lib/stockServer.ts`: las
órdenes existentes se reciben y se editan igual, sin migración.

## 2. Auditoría (`auditLog/{empresa}/events/{evento}`)

- **Leer**: solo Administración (sin cambios).
- **Editar y borrar**: nadie desde el navegador. Ninguna pantalla lo hacía; el registro solo crece.
- **Crear** desde el navegador (`logAudit`, `src/lib/firestore/auditLog.ts`):
  - `actorUid` debe ser el usuario con sesión;
  - `createdAt` lo pone el servidor (`serverTimestamp()`);
  - solo los campos `action`, `entityId`, `entityName`, `detail`, `actorUid`, `createdAt`, con
    textos de hasta 200 / 500 / 2000 caracteres (`logAudit` los recorta);
  - `action` debe ser una de las acciones del navegador, y solo para los roles que pueden hacer
    esa operación según las reglas de su colección.

### Acciones reservadas al servidor

Las escribe el servidor en la misma transacción que la operación; el navegador no puede crearlas.

| Acción | Operación |
|---|---|
| `sale_register` | `/api/ventas/registrar`, `/api/catalogo/solicitudes/convertir` |
| `sales_policy_update` | `/api/ventas/politica` |
| `stock_adjust` | `/api/inventario/ajustar`, `/api/compras/recibir` |
| `purchase_receive` | `/api/compras/recibir` |

### Acciones del navegador

| Acciones | Roles |
|---|---|
| `inventory_add`, `inventory_update`, `inventory_delete` | admin, logística |
| `purchase_create`, `purchase_update`, `purchase_delete` | admin, compras, logística |
| `customer_add`, `customer_update`, `customer_delete` | admin, ventas |
| `supplier_add`, `supplier_update`, `supplier_delete` | admin, compras |
| `raw_material_add`, `raw_material_update`, `raw_material_delete`, `raw_material_stock_adjust`, `production_register` | admin |

`raw_material_add` y `raw_material_stock_adjust` las escribe también el servidor al recibir una
orden de insumos, pero el alta y el ajuste manual de insumos se registran desde el navegador
(solo Administración), así que no pueden reservarse al servidor. Los eventos del servidor se
distinguen porque llevan además `actorName` y `actorRole`, que el navegador no puede escribir.

### Una sola lista

Las listas viven en `src/lib/auditActions.ts` y se repiten en `firestore.rules` (las reglas no
pueden importar código). `src/lib/auditActions.test.ts` compara ambas, y comprueba además que
`logAudit` no se llama con acciones reservadas y que el servidor escribe las que le corresponden.
**Para añadir una acción nueva hay que añadirla en los dos sitios**; si falta en las reglas, el
evento no se guarda (y `logAudit` no interrumpe la operación).

Los eventos anteriores, sin `actorUid`, se siguen leyendo igual en Configuración → Auditoría de
actividad.

## 3. Orden de publicación

Las reglas (`firebase deploy --only firestore:rules`) y el código (despliegue de la aplicación)
se publican por separado.

**Publicar: primero el código, después las reglas.**

| Combinación | Órdenes de compra | Auditoría |
|---|---|---|
| Código nuevo + reglas anteriores | Funciona igual. | Funciona; los eventos ya llevan `actorUid`. |
| Código nuevo + reglas nuevas | Estado final. | Estado final. |
| Código anterior + reglas nuevas | Crear, editar y cancelar funcionan. Elegir "Parcial" o "Recibida" en el selector de estado se rechaza (mensaje de permisos). | Los eventos del navegador **no se guardan** (les falta `actorUid`); las operaciones no se interrumpen. Los eventos del servidor no se ven afectados. |

Un navegador con la aplicación ya abierta sigue con el código anterior hasta recargar: durante
ese rato pierde sus eventos de auditoría del navegador. Conviene publicar las reglas cuando el
código nuevo lleve un tiempo desplegado.

**Revertir: primero las reglas, después el código.** Revertir solo las reglas es seguro en
cualquier momento (el código nuevo funciona con las reglas anteriores). Si se revierte el código
dejando las reglas nuevas, se cae en la tercera fila de la tabla.

Las rutas del servidor usan el Admin SDK, que no pasa por las reglas: la recepción, el ajuste de
stock, las ventas y la política de precios no dependen de este orden.

## 4. Pruebas

- Reglas: `tests/security-rules/recepcion-auditoria.rules.test.ts` (`npm run test:rules`).
- Integración con el SDK del navegador: `tests/integration/ordenes-auditoria-cliente.integration.test.ts`
  (`npm run test:integration`).
- Sincronía de listas y límites: `src/lib/auditActions.test.ts` (`npm test`).
