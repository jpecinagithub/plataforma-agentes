# Plataforma de agentes

Centralita privada de Jon para coordinar sus agentes Muse: registro
dinámico, inventario gráfico, reporte diario y base MCP. Fase 1: backend y
panel en Oracle, kit del agente v1 y onboarding de Muse 1.

Diseño completo: `../your_files/plataforma-agentes-oracle/diseno-plataforma-agentes.md`
(en el workspace de Muse 1).

## Piezas

- `server/` — API Node + panel web + PostgreSQL. Tras nginx en `/agentes/`,
  puerto local `127.0.0.1:3940`.
- `agent-kit/` — colector Python (solo stdlib), instrucciones permanentes y
  plantilla de onboarding que se instala en cada agente.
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
