import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_ATTACHMENTS_PER_TASK, MAX_ATTACHMENT_BYTES,
  sanitizeFilename, validateAttachmentType, contentDisposition,
} from '../src/attachments.js';
import { attachmentView, agentTaskView } from '../src/views.js';

test('adjuntos: límites publicados', () => {
  assert.equal(MAX_ATTACHMENTS_PER_TASK, 10);
  assert.equal(MAX_ATTACHMENT_BYTES, 20 * 1024 * 1024);
});

test('adjuntos: tipos admitidos y rechazados', () => {
  assert.deepEqual(validateAttachmentType('foto.png', 'image/png'),
    { extension: 'png', mimeType: 'image/png' });
  assert.equal(validateAttachmentType('informe.PDF', 'application/pdf').mimeType, 'application/pdf');
  assert.equal(validateAttachmentType('nota.m4a', 'audio/mp4').extension, 'm4a');
  assert.equal(validateAttachmentType('foto.heic', '').mimeType, 'image/heic');
  // Ejecutables, html y svg (script en el panel) fuera.
  for (const name of ['programa.exe', 'pagina.html', 'dibujo.svg', 'script.js', 'sin-extension']) {
    assert.equal(validateAttachmentType(name, '').error, 'tipo_no_admitido', name);
  }
  // Extensión buena con contenido declarado distinto: fuera.
  assert.equal(validateAttachmentType('foto.png', 'application/pdf').error, 'tipo_no_admitido');
});

test('adjuntos: nombre saneado sin rutas ni controles', () => {
  assert.equal(sanitizeFilename('../../etc/passwd.txt'), 'passwd.txt');
  assert.equal(sanitizeFilename('C:\\Users\\jon\\foto 1.png'), 'foto 1.png');
  assert.equal(sanitizeFilename('foto%20de%20la%20cima.jpg'), 'foto de la cima.jpg');
  assert.equal(sanitizeFilename(''), 'adjunto');
  assert.ok(sanitizeFilename(`${'a'.repeat(300)}.pdf`).length <= 180);
});

test('adjuntos: descarga con nombre original y vista sin storage_name', () => {
  const disposition = contentDisposition('foto de la cima.jpg', true);
  assert.match(disposition, /^inline;/);
  assert.match(disposition, /filename\*=UTF-8''foto%20de%20la%20cima\.jpg/);
  const view = attachmentView({
    id: '11111111-1111-4111-8111-111111111111',
    task_id: '22222222-2222-4222-8222-222222222222',
    original_name: 'foto.png', storage_name: 'secreto-en-disco.png',
    mime_type: 'image/png', size_bytes: '1234', sha256: 'abc',
    uploaded_by: 'jon', created_at: new Date(),
  });
  assert.equal(view.isImage, true);
  assert.equal(view.sizeBytes, 1234);
  assert.ok(!JSON.stringify(view).includes('secreto-en-disco'));
  assert.match(view.agentDownloadPath, /\/api\/agents\/attachments\//);
});

test('adjuntos: la vista del agente los incluye', () => {
  const view = agentTaskView({
    id: 'a', task_id: 't', title: 'T', body: '', author_type: 'jon',
    priority: 'normal', due_at: null, status: 'pendiente',
    task_created_at: new Date(), updated_at: new Date(),
    attachments: [{
      id: 'att-1', task_id: 't', original_name: 'doc.pdf',
      mime_type: 'application/pdf', size_bytes: 10, sha256: 'x',
      uploaded_by: 'jon', created_at: new Date(),
    }],
  });
  assert.equal(view.attachments.length, 1);
  assert.equal(view.attachments[0].originalName, 'doc.pdf');
  assert.equal(view.attachments[0].isImage, false);
});
