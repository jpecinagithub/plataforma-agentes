// Rate limit básico en memoria (ventana fija por clave). Suficiente para una
// instancia única detrás de nginx; no pretende ser un WAF.

export class RateLimiter {
  constructor({ limit, windowMs, now = () => Date.now() }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.buckets = new Map();
  }

  // Registra un intento. Devuelve {allowed, retryAfterSeconds}.
  hit(key) {
    const t = this.now();
    this.#prune(t);
    let bucket = this.buckets.get(key);
    if (!bucket || t >= bucket.resetAt) {
      bucket = { count: 0, resetAt: t + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > this.limit) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - t) / 1000)) };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  reset(key) {
    this.buckets.delete(key);
  }

  #prune(t) {
    if (this.buckets.size < 1000) return;
    for (const [key, bucket] of this.buckets) {
      if (t >= bucket.resetAt) this.buckets.delete(key);
    }
    // Tope duro de memoria aunque todas las ventanas sigan vivas.
    if (this.buckets.size > 10000) this.buckets.clear();
  }
}

// IP del cliente. La app escucha solo en local tras nginx, que pone
// X-Forwarded-For; con TRUST_PROXY=false se usa la IP del socket.
export function clientIp(req, trustProxy = true) {
  if (trustProxy) {
    const xff = req.headers?.['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      return xff.split(',')[0].trim().slice(0, 64);
    }
    const real = req.headers?.['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return real.trim().slice(0, 64);
  }
  return (req.socket?.remoteAddress || 'desconocida').slice(0, 64);
}
