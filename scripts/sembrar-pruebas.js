// Carga una empresa de ejemplo con datos ficticios en el entorno de PRUEBAS:
// una empresa con profesional, prácticas y obras sociales de ejemplo, un
// administrador con contraseña generada, pacientes inventados y algunos
// turnos. Se niega a correr contra producción.
//
// Uso (PowerShell, desde la carpeta del repo):
//   gcloud auth application-default login
//   node scripts/sembrar-pruebas.js bot-whatsapp-staging
const crypto = require("crypto");
const admin = require("../functions/node_modules/firebase-admin");
const {DateTime} = require("../functions/node_modules/luxon");
const {altaEmpresa} = require("../functions/empresas");

const PRODUCCION = "bot-whatsapp-demo-9c4c8";
const proyecto = process.argv[2];

(async () => {
  if (!proyecto) {
    throw new Error("Indicá el proyecto de pruebas: " +
      "node scripts/sembrar-pruebas.js bot-whatsapp-staging");
  }
  if (proyecto === PRODUCCION) {
    throw new Error("Ese es el proyecto de producción. No se siembra acá.");
  }
  admin.initializeApp({projectId: proyecto});
  const db = admin.firestore();
  const auth = admin.auth();

  const clave = crypto.randomBytes(9).toString("base64url");
  const email = `admin.pruebas+${Date.now() % 100000}@example.com`;
  const {empresaId} = await altaEmpresa(db, auth, {
    nombre: "Consultorio de Pruebas", direccion: "Calle Falsa 123",
    email, password: clave, rubro: "consultorio", obrasSociales: true,
    ejemplos: true,
  });

  const zona = "America/Argentina/Buenos_Aires";
  const pacientes = [
    ["5492230000001", "Ana Prueba"], ["5492230000002", "Beto Prueba"],
    ["5492230000003", "Carla Prueba"],
  ];
  const base = `empresas/${empresaId}`;
  for (const [tel, nombre] of pacientes) {
    await db.doc(`${base}/clientes/${tel}`).set({
      nombre, telefono: tel, consentimientoAt: new Date(),
    });
  }
  const [prof] = (await db.collection(`${base}/profesionales`).get()).docs;
  const [serv] = (await db.collection(`${base}/servicios`).get()).docs;
  if (prof && serv) {
    const manana = DateTime.now().setZone(zona).plus({days: 1})
        .set({hour: 10, minute: 0, second: 0, millisecond: 0});
    for (const [i, [tel]] of pacientes.entries()) {
      const ini = manana.plus({minutes: 45 * i});
      const fin = ini.plus({minutes: serv.data().duracionMin || 30});
      await db.collection(`${base}/turnos`).add({
        profesionalId: prof.id, profesionalNombre: prof.data().nombre,
        servicioId: serv.id, servicioNombre: serv.data().nombre,
        precio: serv.data().precio || 0, origen: "panel", clienteId: tel,
        claveDia: `${prof.id}_${ini.toISODate()}`,
        inicio: admin.firestore.Timestamp.fromMillis(ini.toMillis()),
        fin: admin.firestore.Timestamp.fromMillis(fin.toMillis()),
        estado: "reservado", recordatorioEnviado: false,
        creadoAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
  }
  console.log(`Listo en ${proyecto}. Empresa: ${empresaId}`);
  console.log(`Administrador: ${email}`);
  console.log(`Contraseña: ${clave}`);
  console.log("(Solo sirve para este entorno de pruebas.)");
})().catch((e) => {
  console.error("No se pudo sembrar:", e.message);
  process.exit(1);
});
