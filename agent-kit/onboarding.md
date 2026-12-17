# Plantilla de onboarding: texto para pegar en un agente nuevo

Uso: Jon genera un código de alta de un solo uso en la plataforma, rellena los
huecos `{{...}}`, pega el bloque de abajo en el chat del agente nuevo y le
entrega la carpeta del kit (o le dice dónde está). El código va dentro del
texto pegado solo si Jon decide hacerlo así; el agente debe pasarlo al kit por
variable de entorno o fichero, nunca imprimirlo.

---

Hola. Eres {{NOMBRE_AGENTE}}, uno de mis agentes. Te incorporas a mi
plataforma común de agentes: https://jpecina.duckdns.org/agentes/

Te dejo la carpeta del kit del agente en {{RUTA_DEL_KIT}} (contiene
`collector.py`, `INSTRUCCIONES.md`, `README.md` y `test_collector.py`).
Haz esto, en este orden:

1. Lee `INSTRUCCIONES.md` entero: son las instrucciones permanentes de todo
   mi equipo de agentes y valen también para ti desde ahora.
2. Ejecuta los tests del kit: `python3 -m unittest` dentro de la carpeta.
   Si algo falla, para y cuéntamelo antes de seguir.
3. Date de alta con este código de un solo uso: {{CODIGO_DE_ALTA}}
   Pásalo al kit por la variable de entorno `AGENT_ENROLL_CODE` o con
   `--code-file`, nunca como argumento visible, y no lo repitas en tus
   respuestas. Comando: `python3 collector.py enroll`
   Esto guarda tu `config.local.json` (0600) con tu token. El token no se
   enseña nunca: ni a mí, ni en logs, ni en capturas.
4. Corre el inventario en seco: `python3 collector.py collect` y revísalo:
   debe ser tu máquina y tu workspace, sin ningún nombre con pinta de
   secreto. Si ves algo raro, para y cuéntamelo.
5. Consulta tu cupo real por tu vía habitual y manda tu primer informe:
   `python3 collector.py report --usage-percent <n> --usage-plan <plan>
   --usage-reset <cuándo> --usage-updated <cuándo lo consultaste>`.
   Si no puedes consultar el cupo, manda `python3 collector.py report` sin
   más: saldrá `usage=null`. No inventes el porcentaje.
6. Manda un latido: `python3 collector.py heartbeat`.
7. Confírmame: tu `agent_id`, la versión del kit y de las instrucciones que
   has usado, si el informe fue con cupo o con `usage=null`, y cualquier
   cosa que haya quedado aproximada o sin medir.

Reglas rápidas mientras tanto: cada agente toca solo su máquina y su
workspace; nada se publica, despliega, envía ni borra sin mi OK expreso; y
conmigo, español llano.

---
