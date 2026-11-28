# Ajuste de stock y recepción de órdenes: todo o nada

El ajuste de stock (Inventario → "Ajustar stock") y la recepción de una orden de compra
(Compras / Recepciones / Inventario → "Recibir") se guardan en el **servidor**, cada uno en
**una sola transacción** de Firestore. O se guarda todo (existencias, movimientos, la orden y la
auditoría) o no se guarda nada.

| Operación | Ruta | Lógica | Llamada desde el navegador |
|---|---|---|---|
| Ajuste de stock | `POST /api/inventario/ajustar` | `adjustStockServer` (`src/lib/stockServer.ts`) | `adjustStock` (`src/lib/firestore/inventory.ts`) |
| Recepción de orden | `POST /api/compras/recibir` | `receivePurchaseOrderServer` (`src/lib/stockServer.ts`) | `receivePurchaseOrder` (`src/lib/firestore/purchases.ts`) |

Autorización en `src/lib/stockAuth.ts` (mismo esquema que `salesAuth.ts`): el uid sale del
Firebase ID token; el rol, la empresa y su estado, del perfil en Firestore. El `workspaceId` del
cuerpo solo se compara: si no es el del perfil, se rechaza.

## Quién puede operar (igual que antes)

- **Ajuste**: Admin y Logística (los roles que las reglas ya dejaban escribir `inventory` e
  `inventoryMovements`, y los que ven el botón). Módulo `inventario` encendido.
- **Recepción de productos**: Admin y Logística. Módulo `recepciones` encendido.
- **Recepción de insumos**: solo Admin (como las reglas de `rawMaterials`).
- Empresa activa en todos los casos. Ventas y Compras no operan.

No hay cambios en `firestore.rules`, ni índices, ni migración de datos, ni variables de entorno
nuevas: las rutas usan el mismo Admin SDK que `/api/ventas/registrar`.

## Qué hace cada transacción

**Ajuste** — lee el producto dentro de la transacción y escribe:

- `inventory/{ws}/items/{id}.currentStock`
- movimiento `inventoryMovements/{ws}/records/<op>_m0`
- auditoría `auditLog/{ws}/events/ajuste_<op>` (`stock_adjust`)

**Recepción** — lee la orden y los productos dentro de la transacción y escribe:

- existencias de cada producto (una vez por producto, aunque aparezca en varias líneas)
- un movimiento por línea recibida: `<op>_m<índice de la línea>` (serie, lote, foto, nota y
  referencia como antes)
- la orden: `qtyReceived` acumulado, `status` (`parcial` / `recibida`), `receivedDate` y la marca
  `receiptOperations.<op>`
- auditoría: `recepcion_<op>` (`purchase_receive`) y `recepcion_<op>_l<índice>` por línea
- en órdenes de insumos: `users/{ws}/rawMaterials`, `rawMaterialMovements/<op>_m<índice>` y, si la
  línea era un insumo nuevo, el insumo `<op>_rm<índice>`

El costo del producto no se recalcula al recibir (tampoco se hacía antes).

## Reintentos

El navegador genera un `operationId` por operación y lo **conserva mientras se reintenta con los
mismos datos** (`operationIdFor`, `src/lib/stockShared.ts`); si la persona cambia algo, se genera
otro. En el servidor:

- la misma operación repetida devuelve `ok` con `alreadyRegistered: true` y no vuelve a sumar;
- el mismo `operationId` con datos distintos se rechaza (`operation_mismatch`, 409);
- cada recepción parcial es una operación distinta.

## Operaciones simultáneas

Las existencias y lo pendiente de la orden se leen dentro de la transacción, así que dos
operaciones a la vez se ordenan entre sí: el resultado es el inicial más la suma de ambas, con un
movimiento por operación. Dos recepciones de la misma orden nunca reciben más de lo pedido: la
que llega segunda se valida contra lo que dejó la primera.

## Rechazos (no se escribe nada)

| Código | HTTP | Caso |
|---|---|---|
| `insufficient_stock` | 409 | la salida dejaría existencias negativas |
| `over_receipt` | 409 | se intenta recibir más de lo pendiente |
| `order_closed` | 409 | la orden ya está recibida o cancelada |
| `order_changed` | 409 | la línea no coincide con la orden actual |
| `operation_mismatch` | 409 | mismo `operationId`, datos distintos |
| `not_found` | 404 | producto, insumo u orden inexistente en la empresa |
| `invalid` | 400 / 413 | cantidades no enteras o fuera de rango, cuerpo demasiado grande |
| `forbidden` / `unauthenticated` | 403 / 401 | rol, empresa, módulo o sesión |

Límites: 100 líneas por recepción, cantidades hasta 1 000 000, cuerpo de 128 KB. Las cantidades
de productos son enteras; las de insumos admiten decimales.

## Cambios de comportamiento a tener en cuenta

- **Salida mayor que las existencias**: antes las existencias se recortaban a 0 y el movimiento
  guardaba la cantidad completa (dejaba de conciliar). Ahora se rechaza con un mensaje que indica
  lo disponible.
- **Recepción sin permiso sobre el inventario**: antes la orden podía quedar "recibida" aunque el
  paso de existencias fallara. Ahora se rechaza entera.
- Los eventos de auditoría de estas operaciones incluyen además quién las hizo
  (`actorUid`, `actorName`, `actorRole`).

## Fuera de este cambio

Siguen escribiendo existencias desde el navegador: alta y edición de producto
(`addInventoryItem`, `updateInventoryItem`), importación CSV (`bulkAddInventory`), conteo físico
(`submitConteo`), producción (`registerProduction`, ya transaccional) y el ajuste manual de
insumos (`adjustRawMaterialStock`).

## Pruebas

`tests/integration/inventario-atomico.integration.test.ts` (emuladores de Firestore y Auth,
`npm run test:integration`): falla a mitad sin cambios, reintentos, operaciones simultáneas,
permisos y aislamiento entre empresas, con una comprobación de conciliación
(existencias finales = iniciales + suma de movimientos).
