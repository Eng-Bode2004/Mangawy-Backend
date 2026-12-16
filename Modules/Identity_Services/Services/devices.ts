import type { DeviceType } from '../../../common/constants';

export interface DeviceInfo {
  device_name: string | null;
  device_type: DeviceType;
  operating_system: string | null;
  browser: string | null;
  ip_address: string | null;
  user_agent: string | null;
}

/** Light User-Agent reading for the "where you're signed in" list. */
export function describeDevice(userAgent: string | undefined, ip: string | undefined, deviceName?: string): DeviceInfo {
  const ua = userAgent ?? '';
  const has = (re: RegExp) => re.test(ua);
  const device_type: DeviceType = has(/smart-?tv|appletv|googletv|tizen|webos/i)
    ? 'TV'
    : has(/ipad|tablet/i) || (has(/android/i) && !has(/mobile/i))
      ? 'TABLET'
      : has(/mobi|iphone|android|dart|okhttp/i)
        ? 'MOBILE'
        : has(/windows|macintosh|linux|cros/i)
          ? 'DESKTOP'
          : 'OTHER';
  const operating_system = has(/android/i)
    ? 'Android'
    : has(/iphone|ipad|ios/i)
      ? 'iOS'
      : has(/windows/i)
        ? 'Windows'
        : has(/mac os|macintosh/i)
          ? 'macOS'
          : has(/cros/i)
            ? 'ChromeOS'
            : has(/linux/i)
              ? 'Linux'
              : null;
  const browser = has(/edg\//i)
    ? 'Edge'
    : has(/opr\//i)
      ? 'Opera'
      : has(/samsungbrowser/i)
        ? 'Samsung Internet'
        : has(/chrome|crios/i)
          ? 'Chrome'
          : has(/firefox|fxios/i)
            ? 'Firefox'
            : has(/safari/i)
              ? 'Safari'
              : has(/dart/i)
                ? 'Mangawy app'
                : null;
  return {
    device_name: deviceName?.trim().slice(0, 150) || [browser, operating_system].filter(Boolean).join(' on ') || null,
    device_type,
    operating_system,
    browser,
    ip_address: ip?.replace(/^::ffff:/, '').slice(0, 45) ?? null,
    user_agent: ua ? ua.slice(0, 1000) : null,
  };
}
