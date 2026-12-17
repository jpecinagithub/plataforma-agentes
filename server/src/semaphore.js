// Semáforo de actividad por días naturales en Europe/Madrid.
// Función pura: verde si la última señal fue hoy (día natural de Madrid),
// ámbar si fue ayer, rojo si hace >= 2 días o nunca ha dado señal.

const TZ = 'Europe/Madrid';
const formatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

// Número de día natural (en Madrid) como entero comparable entre fechas.
function madridDayNumber(date) {
  const parts = formatter.formatToParts(date);
  let y = 0, m = 0, d = 0;
  for (const p of parts) {
    if (p.type === 'year') y = Number(p.value);
    else if (p.type === 'month') m = Number(p.value);
    else if (p.type === 'day') d = Number(p.value);
  }
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

/**
 * @param {Date|string|null|undefined} lastSeenAt última señal del agente
 * @param {Date} [now] instante de referencia
 * @returns {{color:'verde'|'ambar'|'rojo', dias:number|null, etiqueta:string}}
 */
export function semaphore(lastSeenAt, now = new Date()) {
  if (lastSeenAt === null || lastSeenAt === undefined) {
    return { color: 'rojo', dias: null, etiqueta: 'nunca ha dado señal' };
  }
  const last = lastSeenAt instanceof Date ? lastSeenAt : new Date(lastSeenAt);
  if (Number.isNaN(last.getTime())) {
    return { color: 'rojo', dias: null, etiqueta: 'nunca ha dado señal' };
  }
  const dias = madridDayNumber(now) - madridDayNumber(last);
  if (dias <= 0) return { color: 'verde', dias: 0, etiqueta: 'hoy' };
  if (dias === 1) return { color: 'ambar', dias: 1, etiqueta: 'ayer' };
  return { color: 'rojo', dias, etiqueta: `hace ${dias} días` };
}
