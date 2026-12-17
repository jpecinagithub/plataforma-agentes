# Plataforma de agentes

Centralita privada de Jon para coordinar sus agentes Muse: registro
dinámico, inventario gráfico, reporte diario, encargos con difusión y
MCP. Fase 1: backend y panel en Oracle, kit v1 y onboarding de Muse 1.
Fase 2: encargos reales (Jon o agente, matriz de estados), kit v2 con
comandos de encargos, texto de incorporación copiable en el panel y kit
descargable desde `/agentes/kit/` para dar de alta a Muse 2-5.

Diseño completo: `../your_files/plataforma-agentes-oracle/diseno-plataforma-agentes.md`
(en el workspace de Muse 1).

## Piezas

- `server/` — API Node + panel web + PostgreSQL. Tras nginx en `/agentes/`,
  puerto local `127.0.0.1:3940`. `server/kit/` son las copias del kit que
  la plataforma sirve en `/agentes/kit/` para el onboarding (sin secretos);
  deben coincidir con `agent-kit/` (hay test que lo comprueba en local).
- `agent-kit/` — colector Python (solo stdlib), instrucciones permanentes,
  skill equipo-agentes y plantilla de onboarding que se instala en cada
  agente.
- `docker-compose.yml` — app + PostgreSQL 16. Secretos en `.env` del
  servidor (0600, fuera de git).

## Despliegue (Oracle)

```bash
cd /opt/plataforma-agentes
# .env con POSTGRES_PASSWORD y, solo en el primer arranque, SETUP_CODE
docker compose up -d --build
curl -s http://127.0.0.1:3940/health
```

nginx hace `proxy_pass http://127.0.0.1:3940/;` desde `location /agentes/`.

## Seguridad

- Panel solo con sesión de Jon; setup inicial de un solo uso con código
  temporal que caduca y se desactiva al crear el admin.
- Cada agente tiene token propio; en servidor solo se guarda su hash y es
  revocable. El token del agente vive en `agent-kit/config.local.json`
  (0600, fuera de git).
- El colector excluye secretos del inventario por diseño y nunca inventa el
  cupo: lo pasa el agente tras consultarlo.
