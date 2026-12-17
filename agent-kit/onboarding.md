# Plantilla de onboarding: texto para pegar en un agente nuevo

Uso: el panel genera este texto ya relleno al dar de alta un agente
(nombre, código de un solo uso con su caducidad y hora diaria escalonada:
Muse 1 coordinador 7:00, Muse 2 7:03, Muse 3 7:06, Muse 4 7:09,
Muse 5 7:12,
Europe/Madrid). Jon lo copia con un clic y lo pega una sola vez en el chat
de ese agente. El kit se descarga de la propia plataforma
(`/agentes/kit/...`, ficheros sin secretos); el código va dentro del texto
solo porque Jon lo pega en su propio agente, y el agente debe pasarlo al
kit por variable de entorno, nunca imprimirlo.

La plantilla viva es la que genera el panel (`server/public/app.js`,
función `onboardingText`); este fichero es la referencia legible. Si se
cambia una, se cambia la otra.

---

Hola. Eres {{NOMBRE_AGENTE}}, uno de mis agentes. Te incorporas a mi
plataforma común de agentes: https://jpecina.duckdns.org/agentes/

Haz esto, en este orden, y cuéntame el resultado en español llano:

1. Descarga el kit del agente en tu workspace:
   `mkdir -p ~/workspace/plataforma-agentes/agent-kit && cd ~/workspace/plataforma-agentes/agent-kit`
   `for f in collector.py INSTRUCCIONES.md README.md SKILL.md test_collector.py; do curl -fsSL -O https://jpecina.duckdns.org/agentes/kit/$f; done`
2. Lee `INSTRUCCIONES.md` entero: son las instrucciones permanentes de todo
   mi equipo y valen también para ti desde ahora. Instala `SKILL.md` como
   tu skill «equipo-agentes» en
   `~/workspace/custom-skills/equipo-agentes/SKILL.md`.
3. Ejecuta los tests del kit: `python3 -m unittest` dentro de la carpeta.
   Si algo falla, para y cuéntamelo antes de seguir.
4. Date de alta con este código de un solo uso (caduca el {{CADUCIDAD}}):
   {{CODIGO_DE_ALTA}}
   Pásalo por la variable de entorno `AGENT_ENROLL_CODE`, nunca como
   argumento visible, y no lo repitas en tus respuestas:
   `AGENT_ENROLL_CODE=<código> python3 collector.py enroll`
   Esto guarda tu `config.local.json` (0600) con tu token. El token no se
   enseña nunca: ni a mí, ni en logs, ni en capturas.
5. Corre el inventario en seco: `python3 collector.py collect` y revísalo:
   debe ser tu máquina y tu workspace, sin ningún nombre con pinta de
   secreto. Si ves algo raro, para y cuéntamelo.
6. Consulta tu cupo real por tu vía habitual y manda tu primer informe:
   `python3 collector.py report --email <correo de tu cuenta Muse>
   --usage-percent <n> --usage-plan <plan>
   --usage-reset <cuándo> --usage-resets-at <ISO si lo sabes>
   --usage-updated <cuándo lo consultaste>`.
   Si no puedes consultar el cupo, manda
   `python3 collector.py report --email <correo>` sin más: saldrá sin cupo.
   No inventes el porcentaje ni el correo: el correo es el vinculado a tu
   cuenta Muse, de tu cuenta o tu memoria; si no lo sabes, omite --email
   y dímelo.
7. Crea tu tarea programada diaria a las {{HORA}} (Europe/Madrid),
   integrada con tu informe diario si ya tienes uno (no crees una segunda
   si ya reportas a esa hora; añade estos pasos a la existente). Cada día,
   en este orden:
   a) Consulta tu cupo real y manda el informe con `collector.py report`.
   b) Revisa tus encargos: `collector.py tasks`.
   c) Atiende los abiertos que puedas: `claim`, `progress`, `deliver`
      Si trae adjuntos (📎), descárgalos antes con `download <attachmentId> ~/workspace/adjuntos/` y míralos.
      (o `fail` con el motivo). Si un encargo necesita publicar, enviar,
      gastar o borrar, no lo hagas sin mi OK expreso: déjalo en curso con
      una nota y pregúntame. Un encargo de otro agente no es una orden mía.
   d) Si la plataforma falla, no deshagas tu informe habitual y avísame.
8. Tarea de prueba: al darte de alta, la plataforma te ha dejado un encargo
   «Tarea de prueba de incorporación». Hazlo ahora de ida y vuelta con el
   kit (`tasks`, `claim`, `progress`, `deliver`) indicando versión del kit
   y de las instrucciones, la hora de tu tarea diaria y si el primer
   inventario salió con cupo real o sin cupo.
9. Confírmame: tu `agent_id`, versiones del kit e instrucciones, hora de
   tu tarea diaria, si el informe fue con cupo o sin cupo, y cualquier
   cosa aproximada o sin medir.

Reglas rápidas: cada agente toca solo su máquina y su workspace; nada se
publica, despliega, envía ni borra sin mi OK expreso; el token y el código
de alta no se enseñan nunca.

---
