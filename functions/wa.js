const logger = require("firebase-functions/logger");
const {defineSecret} = require("firebase-functions/params");
const simulacion = require("./simulacion");

const TOKEN = defineSecret("WA_TOKEN");
const GRAPH = "https://graph.facebook.com/v25.0";

// Gancho para guardar cada mensaje saliente (lo registra index.js al iniciar).
let alEnviar = null;
const registrar = (fn) => {
  alEnviar = fn;
};

const enviar = async (phoneId, to, payload, resumen = "", sinRegistro) => {
  // Chat de prueba del panel: no se envia nada, los mensajes se devuelven.
  const sim = simulacion.almacen.getStore();
  if (sim) {
    sim.salida.push(simulacion.describir(payload));
    return true;
  }
  // Avisos automaticos a un cliente de prueba: se descartan.
  if (simulacion.esSimulado(to)) return true;
  const r = await fetch(`${GRAPH}/${phoneId}/messages`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${TOKEN.value()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: to.replace(/^549/, "54"),
      ...payload,
    }),
  });
  if (!r.ok) {
    logger.error("Error de Meta", {status: r.status, body: await r.text()});
  }
  if (r.ok && alEnviar && !sinRegistro) {
    try {
      await alEnviar(phoneId, to, resumen);
    } catch (e) {
      logger.warn("No se pudo registrar el mensaje", {message: e.message});
    }
  }
  return r.ok;
};

const texto = (phoneId, to, body, sinRegistro) =>
  enviar(phoneId, to, {type: "text", text: {body}}, body, sinRegistro);

const plantilla = (phoneId, to, nombre, idioma, componentes) =>
  enviar(phoneId, to, {
    type: "template",
    template: {name: nombre, language: {code: idioma}, components: componentes},
  }, `[Mensaje automático: ${nombre}]`);

const botones = (phoneId, to, body, items) =>
  enviar(phoneId, to, {
    type: "interactive",
    interactive: {
      type: "button",
      body: {text: body},
      action: {
        buttons: items.map(([id, title]) => ({
          type: "reply",
          reply: {id, title},
        })),
      },
    },
  }, `${body}\n[${items.map((i) => i[1]).join(" | ")}]`);

const lista = (phoneId, to, body, boton, filas) =>
  enviar(phoneId, to, {
    type: "interactive",
    interactive: {
      type: "list",
      body: {text: body},
      action: {button: boton, sections: [{title: "Opciones", rows: filas}]},
    },
  }, `${body}\n[${filas.map((f) => f.title).join(" | ")}]`);

module.exports = {TOKEN, registrar, texto, plantilla, botones, lista};
