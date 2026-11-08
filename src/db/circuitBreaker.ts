import { ApiError } from "../utils/ApiError.js";

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  failureThreshold?: number; // Number of consecutive failures to trip breaker
  cooldownPeriodMs?: number; // Time in ms to wait before attempting half-open recovery
  operationTimeoutMs?: number; // Max time a database query can hang before timing out
}

class DatabaseCircuitBreaker {
  private state: CircuitState = "CLOSED";
  private failureCount = 0;
  private successCount = 0;
  private lastFailureTime = 0;
  private nextProbeTime = 0;

  private readonly failureThreshold: number;
  private readonly cooldownPeriodMs: number;
  private readonly operationTimeoutMs: number;

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.cooldownPeriodMs = options.cooldownPeriodMs ?? 10000; // 10s cooldown
    this.operationTimeoutMs = options.operationTimeoutMs ?? 8000; // 8s timeout
  }

  public getState(): CircuitState {
    const now = Date.now();
    if (this.state === "OPEN" && now >= this.nextProbeTime) {
      this.state = "HALF_OPEN";
      console.warn("[CircuitBreaker] Cooldown elapsed. Entering HALF_OPEN state to test database connectivity.");
    }
    return this.state;
  }

  public async execute<T>(operation: () => Promise<T>, fallback?: () => Promise<T> | T): Promise<T> {
    const currentState = this.getState();

    // 1. Fail Fast if breaker is OPEN
    if (currentState === "OPEN") {
      const waitSec = Math.ceil((this.nextProbeTime - Date.now()) / 1000);
      console.warn(`[CircuitBreaker] DB request rejected fast: circuit is OPEN. Probe in ${waitSec}s.`);
      if (fallback) return fallback();
      throw ApiError.serviceUnavailable(
        `Database circuit breaker is active. Infrastructure is protected against overload. Please retry in ${Math.max(1, waitSec)} seconds.`
      );
    }

    // 2. Execute operation with timeout protection
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Database operation timed out after ${this.operationTimeoutMs}ms`));
        }, this.operationTimeoutMs);
      });

      const result = await Promise.race([operation(), timeoutPromise]);
      if (timer) clearTimeout(timer);

      this.onSuccess();
      return result;
    } catch (err) {
      if (timer) clearTimeout(timer);
      this.onFailure(err);

      if (fallback) {
        console.warn("[CircuitBreaker] Operation failed, executing fallback.");
        return fallback();
      }
      throw err;
    }
  }

  private onSuccess() {
    this.failureCount = 0;
    if (this.state === "HALF_OPEN") {
      this.successCount++;
      if (this.successCount >= 2) {
        this.state = "CLOSED";
        this.successCount = 0;
        console.info("[CircuitBreaker] Database connection recovered. Circuit CLOSED.");
      }
    }
  }

  private onFailure(err: any) {
    this.failureCount++;
    this.lastFailureTime = Date.now();
    const errorMsg = (err as Error)?.message || String(err);

    console.error(
      `[CircuitBreaker] Database failure detected (${this.failureCount}/${this.failureThreshold}):`,
      errorMsg
    );

    if (this.state === "HALF_OPEN" || this.failureCount >= this.failureThreshold) {
      this.state = "OPEN";
      this.nextProbeTime = Date.now() + this.cooldownPeriodMs;
      console.error(
        `[CircuitBreaker] TRIPPED TO OPEN: Database protected from crash. Cooldown: ${this.cooldownPeriodMs}ms.`
      );
    }
  }

  public reset() {
    this.state = "CLOSED";
    this.failureCount = 0;
    this.successCount = 0;
    this.lastFailureTime = 0;
    this.nextProbeTime = 0;
  }
}

export const dbCircuitBreaker = new DatabaseCircuitBreaker();
