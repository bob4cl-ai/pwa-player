/**
 * Screen Wake Lock Manager
 *
 * Suspends screensavers, screen dimming, and idle system sleep while video is
 * actively playing using the W3C Screen Wake Lock API.
 *
 * Critical low-battery sleep/hibernation remains fully respected:
 * 1. OS power managers automatically override 'screen' wake locks on critical battery.
 * 2. When the Battery Status API is available, we also proactively release the
 *    wake lock if the device is discharging at or below 5% battery.
 */

const CRITICAL_BATTERY_LEVEL = 0.05;

export class WakeLockManager {
  /**
   * @param {(active: boolean, reason?: string) => void} [onStateChange]
   */
  constructor(onStateChange = () => {}) {
    this._onStateChange = onStateChange;
    this._sentinel = null;
    this._shouldHold = false;
    this._acquiring = false;
    this._criticalBattery = false;
    this._battery = null;

    this._handleVisibilityChange = this._handleVisibilityChange.bind(this);
    this._handleBatteryChange = this._handleBatteryChange.bind(this);

    document.addEventListener('visibilitychange', this._handleVisibilityChange);
    this._initBatteryMonitor();
  }

  get isSupported() {
    return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
  }

  get isActive() {
    return this._sentinel !== null && !this._sentinel.released;
  }

  async _initBatteryMonitor() {
    if (typeof navigator === 'undefined' || typeof navigator.getBattery !== 'function') {
      return;
    }
    try {
      this._battery = await navigator.getBattery();
      this._handleBatteryChange();
      this._battery.addEventListener('levelchange', this._handleBatteryChange);
      this._battery.addEventListener('chargingchange', this._handleBatteryChange);
    } catch {
      // Battery Status API may be unavailable or restricted; OS still enforces critical battery sleep.
    }
  }

  _handleBatteryChange() {
    if (!this._battery) return;
    const isCritical = !this._battery.charging && this._battery.level <= CRITICAL_BATTERY_LEVEL;
    const changed = isCritical !== this._criticalBattery;
    this._criticalBattery = isCritical;

    if (this._criticalBattery && this.isActive) {
      this._releaseInternal('critical-battery');
    } else if (changed && !this._criticalBattery && this._shouldHold) {
      this._acquireInternal();
    }
  }

  /**
   * Request wake lock when playback starts.
   */
  async activate() {
    this._shouldHold = true;
    await this._acquireInternal();
  }

  /**
   * Immediately release wake lock when playback pauses, ends, or errors.
   */
  async deactivate() {
    this._shouldHold = false;
    await this._releaseInternal('paused');
  }

  async _acquireInternal() {
    if (!this.isSupported || !this._shouldHold || this._criticalBattery) {
      return;
    }
    if (document.visibilityState !== 'visible') {
      return;
    }
    if (this.isActive || this._acquiring) {
      return;
    }

    this._acquiring = true;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      // Guard against deactivation while the async request was in flight
      if (!this._shouldHold || this._criticalBattery || document.visibilityState !== 'visible') {
        await sentinel.release().catch(() => {});
        return;
      }

      this._sentinel = sentinel;
      this._sentinel.addEventListener('release', () => {
        if (this._sentinel === sentinel) {
          this._sentinel = null;
          this._onStateChange(false, 'released');
        }
      }, { once: true });

      this._onStateChange(true, 'active');
    } catch {
      // Request may be rejected by OS battery saver or policy — fail silently without retrying in a loop.
      this._onStateChange(false, 'rejected');
    } finally {
      this._acquiring = false;
    }
  }

  async _releaseInternal(reason) {
    if (!this._sentinel) {
      this._onStateChange(false, reason);
      return;
    }
    const sentinel = this._sentinel;
    this._sentinel = null;
    try {
      await sentinel.release();
    } catch {
      // Ignore release errors if already released by the user agent.
    }
    this._onStateChange(false, reason);
  }

  _handleVisibilityChange() {
    if (document.visibilityState === 'visible' && this._shouldHold && !this._criticalBattery) {
      this._acquireInternal();
    }
  }

  destroy() {
    document.removeEventListener('visibilitychange', this._handleVisibilityChange);
    if (this._battery) {
      this._battery.removeEventListener('levelchange', this._handleBatteryChange);
      this._battery.removeEventListener('chargingchange', this._handleBatteryChange);
    }
    this.deactivate();
  }
}
