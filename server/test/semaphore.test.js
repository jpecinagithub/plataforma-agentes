import { test } from 'node:test';
import assert from 'node:assert/strict';
import { semaphore } from '../src/semaphore.js';

// Referencias en hora de Madrid (CET = UTC+1 en invierno, CEST = UTC+2 en verano).

test('semáforo: señal hoy en Madrid es verde', () => {
  const now = new Date('2026-12-17T10:00:00Z'); // 11:00 en Madrid
  assert.deepEqual(semaphore(new Date('2026-12-17T08:00:00Z'), now),
    { color: 'verde', dias: 0, etiqueta: 'hoy' });
});

test('semáforo: el día natural es el de Madrid, no el UTC', () => {
  // 23:30 UTC del 16 = 00:30 del 17 en Madrid: ya es "hoy" el 17.
  const now = new Date('2026-12-17T10:00:00Z');
  assert.equal(semaphore(new Date('2026-12-16T23:30:00Z'), now).color, 'verde');
  // 22:30 UTC del 16 = 23:30 del 16 en Madrid: fue ayer.
  assert.deepEqual(semaphore(new Date('2026-12-16T22:30:00Z'), now),
    { color: 'ambar', dias: 1, etiqueta: 'ayer' });
});

test('semáforo: ayer ámbar, dos o más días rojo', () => {
  const now = new Date('2026-12-17T10:00:00Z');
  assert.equal(semaphore(new Date('2026-12-16T10:00:00Z'), now).color, 'ambar');
  assert.deepEqual(semaphore(new Date('2026-12-15T10:00:00Z'), now),
    { color: 'rojo', dias: 2, etiqueta: 'hace 2 días' });
  assert.equal(semaphore(new Date('2026-11-01T10:00:00Z'), now).color, 'rojo');
});

test('semáforo: nunca o fecha inválida es rojo sin días', () => {
  const now = new Date('2026-12-17T10:00:00Z');
  for (const value of [null, undefined, 'no-es-fecha']) {
    assert.deepEqual(semaphore(value, now),
      { color: 'rojo', dias: null, etiqueta: 'nunca ha dado señal' });
  }
});

test('semáforo: cambio de hora de primavera (29-mar-2026) no rompe los días', () => {
  // El 29 de marzo Madrid salta de CET a CEST. Señal el 29 a las 10:00 CEST
  // (08:00 UTC) y referencia el 30 a las 10:00 CEST: ayer, ámbar.
  const now = new Date('2026-03-30T08:00:00Z');
  assert.equal(semaphore(new Date('2026-03-29T08:00:00Z'), now).color, 'ambar');
  // Señal el 28 (día anterior al salto): dos días naturales, rojo.
  assert.equal(semaphore(new Date('2026-03-28T09:00:00Z'), now).color, 'rojo');
});

test('semáforo: cambio de hora de otoño (25-oct-2026) no rompe los días', () => {
  const now = new Date('2026-10-26T09:00:00Z'); // 10:00 CET
  assert.equal(semaphore(new Date('2026-10-25T08:00:00Z'), now).color, 'ambar');
  assert.equal(semaphore(new Date('2026-10-26T08:00:00Z'), now).color, 'verde');
});

test('semáforo: una señal con fecha futura cuenta como hoy', () => {
  const now = new Date('2026-12-17T10:00:00Z');
  assert.equal(semaphore(new Date('2026-12-18T10:00:00Z'), now).color, 'verde');
});
