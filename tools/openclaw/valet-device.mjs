// What the assistant should know on every turn about the device it is talking through: which device it
// is, the city it is in and the local time there (user 2026-12-09: the assistant said it did not know
// where the user was, and called a Valet e-ink device an AI Passport badge).
//
// The device reports its family when it connects and its city / UTC offset with `valet.device.set`;
// a before_prompt_build hook turns that into one line of per-turn context. The line is not written to
// the stored history and comes after the cached part of the prompt.

const FAMILIES = {
    'e-ink4-plus': 'Valet 墨水屏随身设备（按住侧键语音提问，回答显示在墨水屏上，也可以念出来）',
    'ai-passport': 'AI Passport 工牌（挂在胸前，语音对话）'
};
const MAX_DEVICES = 64;
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

export function createDeviceRegistry({now = Date.now} = {}) {
    const devices = new Map();
    function touch(id, patch) {
        const next = {...devices.get(id), ...patch, updated: now()};
        devices.delete(id); devices.set(id, next);
        if (devices.size > MAX_DEVICES) devices.delete(devices.keys().next().value);
    }
    return {
        connect(id, family) {
            if (typeof id === 'string' && id && FAMILIES[family]) touch(id, {family});
        },
        // {city, citySource: 'auto'|'manual', utcOffsetMinutes}; false when the values are not acceptable.
        set(id, params) {
            if (typeof id !== 'string' || !id || !params || typeof params !== 'object') return false;
            const patch = {};
            if (params.city !== undefined) {
                const city = params.city;
                if (typeof city !== 'string' || [...city].length > 24 || /[\u0000-\u001f\u007f\[\]<>]/.test(city)) return false;
                patch.city = city.trim();
                patch.citySource = params.citySource === 'manual' ? 'manual' : 'auto';
            }
            if (params.utcOffsetMinutes !== undefined) {
                const offset = params.utcOffsetMinutes;
                if (!Number.isInteger(offset) || offset < -720 || offset > 840) return false;
                patch.utcOffsetMinutes = offset;
            }
            touch(id, patch);
            return true;
        },
        get(id) { return devices.get(id); },
        clear() { devices.clear(); }
    };
}
export const deviceRegistry = createDeviceRegistry();

// agent:<agent>:passport-<deviceId>[-book-<bookId>] -> deviceId
export function deviceIdFromSession(sessionKey) {
    const match = typeof sessionKey === 'string' && sessionKey.match(/^agent:[^:]+:passport-([A-Za-z0-9]+)(?:-|$)/);
    return match ? match[1] : undefined;
}

function localTime(at, offsetMinutes) {
    const t = new Date(at + offsetMinutes * 60000);
    const pad = n => String(n).padStart(2, '0');
    const sign = offsetMinutes < 0 ? '-' : '+', abs = Math.abs(offsetMinutes);
    const zone = `UTC${sign}${Math.floor(abs / 60)}${abs % 60 ? ':' + pad(abs % 60) : ''}`;
    return `${t.getUTCFullYear()}年${t.getUTCMonth() + 1}月${t.getUTCDate()}日 周${WEEKDAYS[t.getUTCDay()]} ` +
        `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}（${zone}）`;
}

export function deviceContext(sessionKey, {registry = deviceRegistry, now = Date.now} = {}) {
    const id = deviceIdFromSession(sessionKey);
    const device = id && registry.get(id);
    if (!device?.family) return undefined;
    const parts = [`主人现在用的是${FAMILIES[device.family]}`];
    if (device.city) parts.push(`所在城市：${device.city}（${device.citySource === 'manual' ? '主人在设备上设定的' : '设备按网络位置自动定位'}）`);
    else parts.push('所在城市：设备还没定位到，需要时问主人');
    if (device.utcOffsetMinutes !== undefined) parts.push(`当地时间：${localTime(now(), device.utcOffsetMinutes)}`);
    return `[设备信息] ${parts.join('；')}。`;
}

export function registerDeviceContext(api, options) {
    api.on('before_prompt_build', (_event, context) => {
        const text = deviceContext(context?.sessionKey, options);
        return text ? {prependContext: text} : undefined;
    });
}
