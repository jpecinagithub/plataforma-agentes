#!/usr/bin/env python3
"""Tests del kit del agente v2. Ejecutar: python3 -m unittest -v

Sin red y sin secretos reales: todo corre sobre un workspace temporal
con nombres de pinta secreta inventados.
"""

import io
import json
import os
import stat
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

import collector


class SecretNameTests(unittest.TestCase):
    def test_secret_names(self):
        for name in (".env", ".env.local", "prod.env", "api_token.txt",
                     "my-secret-dir", "passwords.md", "credentials.json",
                     "server.key", "cert.pem", ".ssh", "config.local.json",
                     "id_rsa", "id_ed25519.pub", "app.keystore",
                     "API_KEY", "private_key.pem"):
            self.assertTrue(collector.is_secret_name(name), name)

    def test_normal_names(self):
        for name in ("proyecto", "README.md", "src", "docs", "monkey",
                     "keyboard", "tokenizer", "secretaria"):
            # "tokenizer"/"secretaria" contienen token/secret: la
            # exclusión es estricta a propósito y también los tapa.
            expected = name in ("tokenizer", "secretaria")
            self.assertEqual(collector.is_secret_name(name), expected, name)


class WorkspaceFixture(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.ws = Path(self.tmp.name) / "workspace"
        self.ws.mkdir()
        # Proyecto normal con directorios pesados y secretos dentro.
        proj = self.ws / "proyecto-uno"
        (proj / "src").mkdir(parents=True)
        (proj / "src" / "main.py").write_text("x" * 100)
        (proj / "node_modules" / "paquete").mkdir(parents=True)
        (proj / "node_modules" / "paquete" / "big.js").write_text("y" * 5000)
        (proj / ".git").mkdir()
        (proj / ".git" / "config").write_text("z" * 5000)
        (proj / ".env").write_text("FAKE=1")
        (proj / "mi-token-secreto").mkdir()
        (proj / "mi-token-secreto" / "a.txt").write_text("no")
        # Top-level con pinta de secreto: ni el nombre debe salir.
        (self.ws / "claves-password").mkdir()
        (self.ws / ".ssh").mkdir()
        # Conectores y skills propios (+ uno con pinta de secreto).
        (self.ws / "custom-connectors" / "custom.ejemplo").mkdir(parents=True)
        (self.ws / "custom-connectors" / "custom.token-x").mkdir()
        (self.ws / "custom-skills" / "mi-skill").mkdir(parents=True)
        # Tareas programadas: el cuerpo jamás debe aparecer.
        cron = self.ws / "cron.d" / "daily"
        cron.mkdir(parents=True)
        (cron / "informe-diario__daily@09:00:00.md").write_text(
            "CUERPO-QUE-NO-DEBE-SALIR")
        archive = self.ws / "cron.d" / "_archive"
        archive.mkdir()
        (archive / "vieja__daily@08:00:00.md").write_text("vieja")
        goal_cron = self.ws / "goals" / "mi-objetivo" / "crons" / "weekly"
        goal_cron.mkdir(parents=True)
        (goal_cron / "revision__weekly@mon.md").write_text(
            "OTRO-CUERPO-PRIVADO")

    def tearDown(self):
        self.tmp.cleanup()

    def inventory(self, **kw):
        kw.setdefault("include_software", False)
        return collector.collect_inventory(self.ws, home=self.ws, **kw)


class InventoryTests(WorkspaceFixture):
    def test_structure_and_versions(self):
        inv = self.inventory()
        self.assertEqual(inv["kit_version"], "2.2.0")
        self.assertEqual(inv["instructions_version"], 2)
        self.assertTrue(inv["hostname"])
        for key in ("os", "cpu", "memory", "disk", "software",
                    "connectors", "skills", "scheduled_tasks",
                    "projects", "folder_index", "usage"):
            self.assertIn(key, inv)
        self.assertIn("workspace", inv["disk"])
        self.assertIn("home", inv["disk"])
        self.assertIsNotNone(inv["disk"]["workspace"]["total_bytes"])

    def test_account_email_optional_and_validated(self):
        self.assertIsNone(self.inventory()["account_email"])
        inv = self.inventory(email=" Agente@Ejemplo.com ")
        self.assertEqual(inv["account_email"], "agente@ejemplo.com")
        payload = collector.to_server_payload(inv)
        self.assertEqual(payload["accountEmail"], "agente@ejemplo.com")
        with self.assertRaises(SystemExit):
            collector.clean_email("no-es-correo")

    def test_usage_null_by_default(self):
        self.assertIsNone(self.inventory()["usage"])
        self.assertIsNone(collector.build_usage())

    def test_usage_when_reported(self):
        usage = collector.build_usage(percent=42.5, plan="Plan X",
                                      reset="2026-12-20",
                                      updated="2026-12-17T10:00:00Z")
        self.assertEqual(usage["percent"], 42.5)
        self.assertEqual(usage["source"], "agent_reported")
        self.assertEqual(self.inventory(usage=usage)["usage"], usage)
        with self.assertRaises(SystemExit):
            collector.build_usage(percent=150)

    def test_no_secret_names_anywhere(self):
        text = json.dumps(self.inventory())
        for forbidden in (".env", "mi-token-secreto", "claves-password",
                          ".ssh", "custom.token-x", "CUERPO-QUE-NO-DEBE",
                          "OTRO-CUERPO-PRIVADO"):
            self.assertNotIn(forbidden, text)

    def test_connectors_and_skills(self):
        inv = self.inventory()
        self.assertEqual(inv["connectors"]["custom"], ["custom.ejemplo"])
        # El de nombre con "token" se cuenta sin mostrar el nombre.
        self.assertEqual(inv["connectors"]["excluded_secret_like"], 1)
        self.assertEqual(inv["skills"]["custom"], ["mi-skill"])
        self.assertEqual(inv["skills"]["excluded_secret_like"], 0)

    def test_scheduled_tasks_names_and_schedules_only(self):
        inv = self.inventory()
        tasks = {(t["name"], t["schedule"], t["source"])
                 for t in inv["scheduled_tasks"]}
        self.assertIn(("informe-diario", "daily@09:00:00", "cron.d"), tasks)
        self.assertIn(("revision", "weekly@mon", "goals/mi-objetivo"),
                      tasks)
        self.assertEqual(inv["scheduled_tasks_archived"], 1)
        self.assertNotIn("vieja",
                         [t["name"] for t in inv["scheduled_tasks"]])

    def test_project_size_skips_heavy_dirs_but_counts_them(self):
        inv = self.inventory()
        proj = next(p for p in inv["projects"]
                    if p["name"] == "proyecto-uno")
        # Solo cuentan los 100 bytes de src/main.py (aprox.): ni
        # node_modules (5000) ni .git (5000) ni el dir secreto.
        self.assertEqual(proj["size_bytes_approx"], 100)
        self.assertEqual(proj["skipped_dirs"].get("node_modules"), 1)
        self.assertEqual(proj["skipped_dirs"].get(".git"), 1)
        self.assertTrue(proj["last_activity"])
        names = [p["name"] for p in inv["projects"]]
        self.assertNotIn("claves-password", names)
        self.assertNotIn(".ssh", names)

    def test_folder_index_depth_and_cap(self):
        inv = self.inventory(folder_limit=5)
        self.assertLessEqual(len(inv["folder_index"]), 5)
        self.assertTrue(all(e["depth"] in (1, 2)
                            for e in inv["folder_index"]))
        self.assertTrue(inv["folder_index_truncated"])
        paths = [e["path"] for e in inv["folder_index"]]
        self.assertIn("proyecto-uno", paths)
        self.assertNotIn("proyecto-uno/node_modules", paths)


class EnrollAndReportTests(WorkspaceFixture):
    def _args(self, **over):
        base = dict(workspace=str(self.ws), config=None, base_url=None,
                    timeout=5.0, code_file=None, name=None, force=False,
                    out=None, usage_percent=None, usage_plan=None,
                    usage_reset=None, usage_updated=None)
        base.update(over)
        return type("Args", (), base)()

    def test_enroll_saves_0600_and_never_prints_secrets(self):
        config = Path(self.tmp.name) / "config.local.json"
        fake = {"agent_id": "agente-test", "token": "TOKEN-FALSO-123"}
        with mock.patch.dict(os.environ,
                             {"AGENT_ENROLL_CODE": "CODIGO-FALSO-9"}), \
                mock.patch.object(collector, "http_post_json",
                                  return_value=(200, fake)) as post:
            out = io.StringIO()
            with redirect_stdout(out):
                collector.cmd_enroll(self._args(config=str(config)))
        printed = out.getvalue()
        self.assertNotIn("TOKEN-FALSO-123", printed)
        self.assertNotIn("CODIGO-FALSO-9", printed)
        self.assertIn("agente-test", printed)
        url, payload = post.call_args[0]
        self.assertTrue(url.endswith("/api/agents/enroll"))
        self.assertEqual(payload["code"], "CODIGO-FALSO-9")
        saved = json.loads(config.read_text())
        self.assertEqual(saved["agent_id"], "agente-test")
        self.assertEqual(saved["base_url"], collector.DEFAULT_BASE_URL)
        mode = stat.S_IMODE(config.stat().st_mode)
        self.assertEqual(mode, 0o600)

    def test_enroll_refuses_overwrite_without_force(self):
        config = Path(self.tmp.name) / "config.local.json"
        config.write_text("{}")
        with mock.patch.dict(os.environ,
                             {"AGENT_ENROLL_CODE": "CODIGO-FALSO-9"}):
            with self.assertRaises(SystemExit):
                collector.cmd_enroll(self._args(config=str(config)))

    def test_report_sends_bearer_and_null_usage(self):
        config = Path(self.tmp.name) / "config.local.json"
        collector.write_config(config, {
            "base_url": collector.DEFAULT_BASE_URL,
            "agent_id": "agente-test", "token": "TOKEN-FALSO-123"})
        real_collect = collector.collect_inventory
        with mock.patch.object(collector, "http_post_json",
                               return_value=(200, {"ok": True})) as post, \
                mock.patch.object(
                    collector, "collect_inventory",
                    wraps=lambda ws, usage=None, email=None: real_collect(
                        ws, home=ws, usage=usage, email=email,
                        include_software=False)):
            out = io.StringIO()
            with redirect_stdout(out):
                collector.cmd_report(self._args(config=str(config)))
        url, payload = post.call_args[0]
        self.assertTrue(url.endswith("/api/agents/inventory"))
        self.assertEqual(post.call_args[1]["token"], "TOKEN-FALSO-123")
        self.assertIsNone(payload["quota"])
        self.assertEqual(payload["kitVersion"], collector.KIT_VERSION)
        self.assertNotIn("TOKEN-FALSO-123", out.getvalue())

    def test_http_error_is_scrubbed(self):
        err = collector.HttpError("HTTP 401: token TOKEN-FALSO-123 mal")
        self.assertNotIn("TOKEN-FALSO-123",
                         collector.scrub(err, "TOKEN-FALSO-123"))


class TaskCommandTests(WorkspaceFixture):
    """Encargos del kit sin red: HTTP simulado, token nunca impreso."""

    def _args(self, **over):
        base = dict(workspace=str(self.ws), config=None, base_url=None,
                    timeout=5.0, json=False, assignment_id="asig-1",
                    note=None, result=None, result_file=None, error=None,
                    to=None, title=None, body=None, priority="normal",
                    due=None, attachment_id="att-1", dest=None)
        base.update(over)
        return type("Args", (), base)()

    def _config(self):
        config = Path(self.tmp.name) / "config.local.json"
        collector.write_config(config, {
            "base_url": collector.DEFAULT_BASE_URL,
            "agent_id": "agente-test", "token": "TOKEN-FALSO-123"})
        return str(config)

    def test_tasks_lists_open_with_origin(self):
        encargos = {"encargos": [{
            "assignmentId": "asig-1", "title": "Prueba", "body": "detalle",
            "authorLabel": "Jon", "priority": "alta", "dueAt": None,
            "status": "pendiente", "progressNote": None,
            "resultText": None, "errorText": None}]}
        with mock.patch.object(collector, "http_get_json",
                               return_value=(200, encargos)) as get:
            out = io.StringIO()
            with redirect_stdout(out):
                collector.cmd_tasks(self._args(config=self._config()))
        self.assertTrue(get.call_args[0][0].endswith("/api/agents/tasks"))
        self.assertEqual(get.call_args[1]["token"], "TOKEN-FALSO-123")
        printed = out.getvalue()
        self.assertIn("PENDIENTE", printed)
        self.assertIn("asig-1", printed)
        self.assertIn("de Jon", printed)
        self.assertNotIn("TOKEN-FALSO-123", printed)

    def test_claim_progress_deliver_fail_paths(self):
        ok = (200, {"assignment": {"id": "asig-1", "status": "reclamado"}})
        with mock.patch.object(collector, "http_post_json",
                               return_value=ok) as post:
            out = io.StringIO()
            with redirect_stdout(out):
                collector.cmd_claim(self._args(config=self._config()))
                collector.cmd_progress(self._args(
                    config=self._config(), note="voy"))
                collector.cmd_deliver(self._args(
                    config=self._config(), result="hecho"))
                collector.cmd_fail(self._args(
                    config=self._config(), error="no pude"))
        urls = [c[0][0] for c in post.call_args_list]
        self.assertTrue(urls[0].endswith("/api/agents/tasks/asig-1/claim"))
        self.assertTrue(urls[1].endswith("/api/agents/tasks/asig-1/progress"))
        self.assertTrue(urls[2].endswith("/api/agents/tasks/asig-1/deliver"))
        self.assertTrue(urls[3].endswith("/api/agents/tasks/asig-1/fail"))
        payloads = [c[0][1] for c in post.call_args_list]
        self.assertEqual(payloads[1], {"note": "voy"})
        self.assertEqual(payloads[2], {"result": "hecho"})
        self.assertEqual(payloads[3], {"error": "no pude"})
        self.assertNotIn("TOKEN-FALSO-123", out.getvalue())

    def test_tasks_shows_attachments_with_download_hint(self):
        encargos = {"encargos": [{
            "assignmentId": "asig-1", "title": "Mira la foto", "body": "",
            "authorLabel": "Jon", "priority": "normal", "dueAt": None,
            "status": "pendiente", "progressNote": None,
            "resultText": None, "errorText": None,
            "attachments": [{
                "id": "att-1", "originalName": "cima.jpg",
                "mimeType": "image/jpeg", "sizeBytes": 1234}]}]}
        with mock.patch.object(collector, "http_get_json",
                               return_value=(200, encargos)):
            out = io.StringIO()
            with redirect_stdout(out):
                collector.cmd_tasks(self._args(config=self._config()))
        printed = out.getvalue()
        self.assertIn("cima.jpg", printed)
        self.assertIn("download att-1", printed)
        self.assertNotIn("TOKEN-FALSO-123", printed)

    def test_download_to_folder_uses_original_name(self):
        dest_dir = Path(self.tmp.name) / "adjuntos"
        def fake_download(url, dest, token=None, timeout=120.0):
            Path(dest).write_bytes(b"contenido")
            return 200, 9, "inline; filename*=UTF-8''foto%20cima.jpg"
        with mock.patch.object(collector, "http_download",
                               side_effect=fake_download) as dl:
            out = io.StringIO()
            with redirect_stdout(out):
                collector.cmd_download(self._args(
                    config=self._config(), dest=str(dest_dir) + "/"))
        self.assertTrue(dl.call_args[0][0].endswith(
            "/api/agents/attachments/att-1"))
        self.assertEqual(dl.call_args[1]["token"], "TOKEN-FALSO-123")
        final = dest_dir / "foto cima.jpg"
        self.assertEqual(final.read_bytes(), b"contenido")
        self.assertNotIn("TOKEN-FALSO-123", out.getvalue())

    def test_assign_marks_agent_author(self):
        resp = {"task": {"assignments": [
            {"agentId": "x", "agentName": "Muse 2"}]}}
        with mock.patch.object(collector, "http_post_json",
                               return_value=(201, resp)) as post:
            out = io.StringIO()
            with redirect_stdout(out):
                collector.cmd_assign(self._args(
                    config=self._config(), to="Muse 2",
                    title="Ayuda", body="detalle"))
        url, payload = post.call_args[0]
        self.assertTrue(url.endswith("/api/agents/tasks"))
        self.assertEqual(payload["agentNames"], ["Muse 2"])
        self.assertIn("no como orden de Jon", out.getvalue())


if __name__ == "__main__":
    unittest.main()
