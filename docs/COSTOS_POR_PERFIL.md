# Costo, ganancia y margen por perfil

Cada perfil ve el costo, la ganancia y el margen solo si le corresponde, tanto en pantalla como
en los datos que su sesión puede obtener.

## Matriz

Única fuente de verdad: `src/lib/costVisibility.ts` (`canSeeCost(rol)`, `canSeeProfit(rol)`).
Pantallas, exportaciones, hooks y rutas de servidor consultan ese módulo.

| Perfil         | Costo de compra | Ganancia y margen |
|----------------|:---------------:|:-----------------:|
| Administración | sí              | sí                |
| Compras        | sí              | no                |
| Logística      | sí              | no                |
| Ventas         | no              | no                |

Un rol desconocido o ausente no ve nada.

### Decisiones del negocio (noviembre de 2026)

Compras y Logística conservan el acceso al costo de compra. Ventas queda sin acceso a costo,
ganancia y margen, en pantalla y en los datos. Fundamento:

- **Compras** ve el costo de compra (arma órdenes de compra) pero no ganancia ni margen.
- **Logística** ve el costo de compra porque hoy crea y edita productos (el costo unitario es un
  campo de ese formulario), importa inventario, recibe órdenes de compra y arma las sugerencias
  de reposición con su costo. No ve ganancia ni margen. Si el negocio decide que tampoco vea el
  costo, antes hay que mover esas escrituras de inventario al servidor; cambiar solo la matriz
  no basta.
- Compras y Logística ven a la vez costo y precio de lista de cada producto, así que pueden
  deducir el margen de lista de un producto (no la ganancia real de las ventas).

## En pantalla

Los perfiles sin permiso no ven costo, ganancia ni margen en: nueva venta (resumen del pedido),
venta rápida, recibo/comprobante, historial y análisis de ventas, exportación CSV de ventas,
dashboard del rol, clientes, inventario (lista, detalle, CSV y PDF) y configuración (reporte por
correo). Lo que ve Administración no cambia.

## En los datos

Las reglas de Firestore no pueden ocultar campos de un documento. Por eso:

- **Quien ve el costo** lee los documentos de inventario directamente, como siempre.
  **Quien ve la ganancia** (Administración) lee los documentos de ventas directamente.
- **Quien no** pide las listas al servidor, ya sin esos campos:
  - `GET /api/inventario/lista`: inventario de su empresa (existencias, precio de lista…).
  - `GET /api/ventas/lista?dias=N`: ventas de los últimos N días (1 a 180, hasta 1000 registros,
    los mismos topes que la lectura directa).
- `src/lib/costScopedData.ts` elige la fuente según el rol; `useInventory`, `useSales`, la venta
  rápida, el inventario y las alertas de stock pasan por ahí.

Las rutas verifican el token, toman rol y empresa del perfil (nunca de la URL ni del cuerpo),
exigen empresa activa, responden `no-store` y devuelven una lista de campos permitidos
(`INVENTORY_PUBLIC_FIELDS`, `SALE_PUBLIC_FIELDS`). **Un campo nuevo no llega a esos perfiles
hasta agregarlo a esa lista a propósito**; si contiene costo o ganancia, no se agrega.

El reporte de prueba por correo (`/api/send-test-report`) incluye ganancia y margen: solo lo
puede pedir quien ve la ganancia.

### Reglas de Firestore

| Colección                       | Lectura directa antes               | Lectura directa ahora        |
|---------------------------------|-------------------------------------|------------------------------|
| `inventory/{empresa}/items`     | Admin, Logística, Ventas, Compras   | Admin, Logística, Compras    |
| `sales/{empresa}/records`       | Admin, Ventas                       | Admin                        |
| `inventoryMovements/{empresa}/records` | Admin, Logística, Ventas     | Admin, Logística             |

Las escrituras no cambian: Ventas sigue pudiendo cambiar el estado de pago de una venta
existente (`paymentStatus`/`updatedAt`) y el resto lo registra el servidor.

Las listas de roles de las reglas deben coincidir con la matriz. `tests/security-rules/costos.rules.test.ts`
lo comprueba rol por rol: si se cambia la matriz sin cambiar las reglas (o al revés), falla.

## Publicación: el orden importa

Este cambio necesita **dos** publicaciones separadas, en este orden:

1. **Primero el código** (despliegue de la app). Con el código nuevo y las reglas anteriores
   todo funciona: Ventas ya lee por el servidor.
2. **Comprobar** con una cuenta de Ventas que abre Ventas, Inventario, Clientes, Cuentas por
   cobrar y el Dashboard, y que registra una venta.
3. **Después las reglas** (`firebase deploy --only firestore:rules`).

Si se publican las reglas antes que el código, las pantallas de Ventas dejan de cargar
inventario e historial hasta que llegue el código nuevo.

Después de publicar las reglas, una pestaña de Ventas que siga abierta con la versión anterior
de la app debe recargarse.

Para volver atrás: primero restaurar las reglas anteriores y después el código.

## Pruebas

- Unitarias: `src/lib/costVisibility.test.ts`, `src/components/ui/InvoiceModal.test.tsx`.
- Reglas: `tests/security-rules/costos.rules.test.ts` (`npm run test:rules`).
- Integración: `tests/integration/costos-perfil.integration.test.ts` (`npm run test:integration`).

Las de reglas e integración usan el emulador indicado en `FIRESTORE_EMULATOR_HOST` /
`FIREBASE_AUTH_EMULATOR_HOST`.
