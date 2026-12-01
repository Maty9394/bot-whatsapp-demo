const logger = require("firebase-functions/logger");
const {defineSecret} = require("firebase-functions/params");

const TOKEN = defineSecret("WA_TOKEN");
const GRAPH = "https://graph.facebook.com/v25.0";

const enviar = async (phoneId, to, payload) => {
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
  return r.ok;
};

const texto = (phoneId, to, body) =>
  enviar(phoneId, to, {type: "text", text: {body}});

const plantilla = (phoneId, to, nombre, idioma, componentes) =>
  enviar(phoneId, to, {
    type: "template",
    template: {name: nombre, language: {code: idioma}, components: componentes},
  });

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
  });

const lista = (phoneId, to, body, boton, filas) =>
  enviar(phoneId, to, {
    type: "interactive",
    interactive: {
      type: "list",
      body: {text: body},
      action: {button: boton, sections: [{title: "Opciones", rows: filas}]},
    },
  });

module.exports = {TOKEN, texto, plantilla, botones, lista};
