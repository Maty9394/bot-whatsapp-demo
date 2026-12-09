# Entorno de pruebas (staging)

Un segundo proyecto de Firebase, separado de producción, para probar cambios
antes de que lleguen a los consultorios. Tiene su propia base de datos, sus
propios usuarios y sus propios secretos. **Nunca se cargan datos reales de
pacientes ahí.**

- Producción: `bot-whatsapp-demo-9c4c8` (alias `default`)
- Pruebas: `bot-whatsapp-staging` (alias `staging`). Si lo creás con otro
  nombre, cambialo en `.firebaserc`.

## Crearlo (una sola vez)

1. En https://console.firebase.google.com creá el proyecto
   `bot-whatsapp-staging` y pasalo al plan Blaze (igual que producción).
2. Firestore: creá la base en modo producción, en la misma región que la de
   producción.
3. Authentication: activá "Email/contraseña" y pasá a **Identity Platform**
   (hace falta para la verificación en dos pasos).
4. Configuración del proyecto → "Agregar app" → Web. Sin esto el panel no
   encuentra su configuración.
5. Storage (opcional): activalo si vas a probar los archivos del paciente.

## Secretos propios

Cada entorno tiene sus secretos. **No copies los de producción.** Para pruebas
usá el número de prueba que da Meta en su app de desarrollador y una clave de
IA aparte con tope de gasto bajo.

```powershell
firebase functions:secrets:set WA_TOKEN -P staging
firebase functions:secrets:set WA_VERIFY_TOKEN -P staging
firebase functions:secrets:set ANTHROPIC_API_KEY -P staging
```

(El valor lo escribís vos en la terminal cuando lo pide; no lo pegues en
ningún chat ni archivo.)

## Desplegar a pruebas

```powershell
firebase deploy -P staging --only firestore:rules,firestore:indexes
firebase deploy -P staging --only functions
firebase deploy -P staging --only hosting,storage
```

Después, en la app de Meta de pruebas, apuntá el webhook a la función
`whatsapp` del proyecto de pruebas.

## Dos pasos y datos de ejemplo

```powershell
gcloud auth application-default login
node scripts/habilitar-totp.js bot-whatsapp-staging
node scripts/sembrar-pruebas.js bot-whatsapp-staging
```

El segundo script crea una empresa ficticia con profesional, prácticas, obras
sociales, tres pacientes y tres turnos, y muestra el email y la contraseña del
administrador. Se niega a correr contra producción.

El administrador necesita activar la verificación en dos pasos al entrar (es
obligatoria), con una app autenticadora, igual que en producción.

## Probar en localhost contra pruebas

Para ver el panel local conectado al proyecto de pruebas (no a producción):

```powershell
firebase emulators:start --only hosting -P staging
```

y abrí http://localhost:5000/panel/.

## Cómo se usa

1. Armás el cambio en una rama y abrís el pull request.
2. Lo desplegás a pruebas (`-P staging`) y lo probás con los datos de ejemplo.
3. Si anda bien, mergeás y desplegás a producción (sin `-P`, que usa `default`).

Para volver a empezar de cero en pruebas, borrá la empresa de ejemplo desde el
super admin ("Eliminar empresa…") y volvé a correr `sembrar-pruebas.js`.
