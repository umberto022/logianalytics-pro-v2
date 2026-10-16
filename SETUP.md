# LogiAnalytics Pro v2 — Setup

## Stack
- **Frontend**: Next.js 14 + TypeScript + Tailwind CSS
- **Auth**: Firebase Authentication (email/password + Google)
- **Database**: Firestore (tiempo real, sin SQLite)
- **Storage**: Firebase Storage (exportaciones)
- **Hosting**: Vercel (Next.js y rutas API)

## 1. Crear proyecto Firebase

1. Ve a https://console.firebase.google.com
2. Crea un nuevo proyecto
3. Activa **Authentication** → Sign-in methods → Email/Password + Google
4. Activa **Firestore Database** → Modo producción
5. En Configuración del proyecto → Agrega una app Web
6. Copia las credenciales

## 2. Configurar variables de entorno

```bash
cp .env.local.example .env.local
```

Rellena `.env.local` con tus credenciales de Firebase.

## 3. Instalar y ejecutar en desarrollo

```bash
cd logi_analytics_pro_v2
npm install
npm run dev
```

Abre http://localhost:3000

## 4. Desplegar en Vercel

La aplicación requiere servidor para las rutas `/api`, webhooks y tareas programadas.
Vercel publica la aplicación; Firebase mantiene autenticación, datos y reglas.
No publicar la carpeta `out`: puede contener una exportación antigua y no ejecuta las rutas API.

### Preparación (una vez por equipo)

Desde la raíz del proyecto, con Node.js y npm instalados:

```powershell
npx vercel login
npx vercel link --project logianalytics-pro-v2
```

Selecciona el equipo propietario del proyecto existente. Comprueba que `.vercel/project.json`
corresponde a `logianalytics-pro-v2` antes de publicar. No crear un proyecto nuevo por accidente.
`npx` puede solicitar instalar la CLI de Vercel si no está disponible.

En Vercel, comprueba el framework **Next.js**, el comando de build `npm run build`
y el directorio de salida predeterminado del framework (no `out`).
Configura las variables necesarias por entorno, usando `.env.local.example` como referencia;
los secretos permanecen en el servidor, nunca en variables `NEXT_PUBLIC_*`.
Una vista previa que use Firebase de producción también puede modificar datos reales:
usa servicios de prueba para verificar ventas, facturas y mensajes.

### Vista previa y producción

```powershell
# Publicar una vista previa; no cambia el dominio de producción.
npm run deploy

# Publicar en producción, únicamente al decidir liberar los cambios.
npm run deploy:prod
```

Vercel ejecuta el build remoto. No hace falta compilar dos veces para publicar.
Antes de liberar, revisar los cambios y verificar únicamente las funciones afectadas.
Tras publicar, revisar el build y comprobar acceso y las rutas API modificadas.
Los cron de `vercel.json` corresponden a producción; comprobar su configuración al liberar.

Para recuperar una versión anterior desde el proyecto vinculado:

```powershell
npx vercel rollback
```

El rollback de la aplicación no revierte datos, reglas ni cambios externos.
Después de un rollback, Vercel desactiva la asignación automática del dominio;
revisar la liberación siguiente y usar `vercel promote` cuando corresponda.

### Reglas de Firebase (publicación independiente)

Solo cuando se hayan modificado y validado las reglas o los índices:

```powershell
npx firebase-tools login
npx firebase-tools use TU_PROJECT_ID
npx firebase-tools deploy --only firestore:rules,firestore:indexes
```

`firebase.json` conserva Firestore y emuladores; ya no configura hosting estático.
Las reglas de Storage se deben configurar y publicar por separado si se utilizan.

Referencias: [Vercel deploy](https://vercel.com/docs/cli/deploy) y
[rollback](https://vercel.com/docs/instant-rollback).

## 5. Estructura de Firestore

```
users/{userId}              → Perfil del usuario
companies/{companyId}       → Datos de empresa
inventory/{userId}/items/{itemId}           → Inventario
inventoryMovements/{userId}/records/{id}    → Movimientos de stock
sales/{userId}/records/{saleId}             → Ventas
```

## Mejoras vs versión anterior (Streamlit + SQLite)

| Aspecto        | v1 (Streamlit)         | v2 (Next.js + Firebase)           |
|----------------|------------------------|-----------------------------------|
| Auth           | SHA-256 sin salt       | Firebase Auth (industry standard) |
| Base de datos  | SQLite local           | Firestore (nube, tiempo real)     |
| Frontend       | Python/Streamlit       | React + TypeScript                |
| UI             | Básica                 | shadcn/ui + Tailwind CSS          |
| Escalabilidad  | ~100 usuarios          | Millones de usuarios              |
| Seguridad      | Sin rate limiting      | Firebase Auth nativo              |
| Login social   | No                     | Google Sign-In                    |
| Hosting        | Local                  | Vercel (Next.js + API)     |
| PWA            | Meta tags sin soporte  | Manifest + offline ready          |
| Tipos          | Sin type hints         | TypeScript estricto               |
