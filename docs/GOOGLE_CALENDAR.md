# Google Calendar por profesional

Cada profesional puede conectar su cuenta de Google y sus turnos aparecen en su
calendario (reservados, confirmados y asistidos). Es de una sola vía: Nexum
escribe en el calendario, no lee nada de él. Al cancelar o mover un turno, el
evento se borra o se mueve. Los turnos de prueba (simulador) no se copian.

## Cómo se habilita
1. Super admin → editar la empresa → tildar **Permite conectar Google Calendar**.
2. En **Profesionales**, cada tarjeta muestra **Conectar Google Calendar**.
   Quien conecta elige la cuenta de Google y acepta el permiso de calendario.

## Configuración única (Google Cloud)
1. En https://console.cloud.google.com, proyecto `bot-whatsapp-demo-9c4c8`:
   *APIs y servicios → Biblioteca → Google Calendar API → Habilitar*.
2. *Pantalla de consentimiento OAuth*: tipo Externo, nombre "Nexum Salud",
   agregar el permiso `.../auth/calendar.events`.
3. *Credenciales → Crear credenciales → ID de cliente OAuth → Aplicación web*.
   URI de redireccionamiento autorizado: `https://nexumsalud.com.ar/google/callback`
   (para probar en staging, agregar también su dominio).
4. Cargar los secretos (los escribís vos en la terminal, no se pegan en el chat):

```powershell
firebase functions:secrets:set GOOGLE_CLIENT_ID
firebase functions:secrets:set GOOGLE_CLIENT_SECRET
firebase functions:secrets:set GOOGLE_TOKEN_KEY   # una clave larga y aleatoria
```

5. Deploy de funciones y hosting:

```powershell
firebase deploy --only functions,hosting
```

## Cosas a tener en cuenta
- Mientras la app esté en modo **Prueba**, Google vence el acceso a los 7 días
  y solo deja conectar a las cuentas cargadas como usuarios de prueba. Para uso
  real hay que pasarla a **En producción**; Google muestra la advertencia de
  "app no verificada" hasta que se verifique la pantalla de consentimiento.
- El token de acceso se guarda cifrado (AES-256-GCM) en
  `empresas/{id}/googleTokens/{profesional}`, una colección que el navegador no
  puede leer. No cambiar `GOOGLE_TOKEN_KEY` después: los tokens guardados dejarían
  de poder leerse y habría que reconectar.
- Si la persona revoca el acceso desde su cuenta de Google, el panel lo muestra
  como "Sin conectar" la próxima vez que se intente sincronizar.
