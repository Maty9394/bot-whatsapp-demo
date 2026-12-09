// Habilita la verificación en dos pasos con app autenticadora (TOTP) en el
// proyecto de Firebase. Hay que correrlo una sola vez, y antes hay que haber
// pasado Authentication a "Identity Platform" (ver docs/SEGURIDAD.md).
//
// Uso (PowerShell, desde la carpeta del repo):
//   gcloud auth application-default login
//   node scripts/habilitar-totp.js                       (produccion)
//   node scripts/habilitar-totp.js bot-whatsapp-staging  (entorno de pruebas)
const admin = require("../functions/node_modules/firebase-admin");

const PROYECTO = process.argv[2] || "bot-whatsapp-demo-9c4c8";

(async () => {
  admin.initializeApp({projectId: PROYECTO});
  const cfg = await admin.auth().projectConfigManager().updateProjectConfig({
    multiFactorConfig: {
      state: "ENABLED",
      providerConfigs: [{
        state: "ENABLED",
        totpProviderConfig: {adjacentIntervals: 5},
      }],
    },
  });
  console.log("Listo. Configuración de segundo factor:",
      JSON.stringify(cfg.multiFactorConfig));
})().catch((e) => {
  console.error("No se pudo habilitar:", e.message);
  process.exit(1);
});
