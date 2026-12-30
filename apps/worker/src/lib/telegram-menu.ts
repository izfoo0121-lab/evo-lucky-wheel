import type { Env } from '../types.ts';
import { AppError } from '../db/helpers.ts';

const commands = ['start', 'menu', 'wheel', 'vouchers', 'member', 'help', 'channel', 'notify', 'stop', 'id', 'mingguan', 'hentimingguan', 'weekly'] as const;
type Command = typeof commands[number];
type Alerts = 'enabled' | 'disabled' | 'unlinked';
type View = 'wheel' | 'vouchers' | 'member';
type Button = { text: string; web_app: { url: string } } | { text: string; url: string };

export function parseCommand(text: string, username?: string) {
  const [first, arg, ...extra] = text.trim().split(/\s+/);
  const match = /^\/([a-z]+)(?:@([a-z0-9_]+))?$/i.exec(first!);
  if (!match || (match[2] && match[2].toLowerCase() !== username?.toLowerCase())) return;
  const command = match[1]!.toLowerCase() as Command;
  if (!commands.includes(command) || (command !== 'start' && arg)) return;
  return { command, arg: extra.length ? '' : arg ?? '' };
}

export function channelUrl(value?: string): string | undefined {
  // Only a public channel handle or a Telegram invite. No redirects or query strings.
  if (!value || !/^https:\/\/t\.me\/(?:[A-Za-z][A-Za-z0-9_]{4,31}|\+[A-Za-z0-9_-]{10,128})\/?$/.test(value)) return;
  if (/\/(?:your_official_channel|share|login|proxy|socks|joinchat)\/?$/i.test(value)) return;
  return value;
}

// Invitations can be shared in the private Bot chat, never in web config.
export function publicChannelUrl(value?: string) {
  const url = channelUrl(value);
  return url && !url.startsWith('https://t.me/+') ? url : null;
}

export function clubUrl(env: Env, arg: string): URL {
  let url: URL;
  try {
    url = new URL(env.WEBAPP_PUBLIC_URL ?? '');
  } catch {
    throw new AppError(503, 'TG_CONFIG_MISSING', 'Invalid Mini App URL');
  }
  const local = env.APP_ENV === 'local' && url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new AppError(503, 'TG_CONFIG_MISSING', 'Invalid Mini App URL');
  }
  if (/^sales_[a-zA-Z0-9_-]{3,32}$/.test(arg)) url.searchParams.set('sales', arg.slice(6));
  if (/^ref_[a-zA-Z0-9_-]{1,32}$/.test(arg)) url.searchParams.set('ref', arg.slice(4));
  url.searchParams.set('utm_source', 'tg_bot');
  return url;
}

const alertHelp = 'Peringatan adalah pilihan. Taip /notify untuk menerima makluman putaran baharu, baucar baharu dan baucar yang hampir tamat tempoh. Tiada mesej promosi. Taip /stop untuk berhenti pada bila-bila masa.';

export function telegramMenu(env: Env, base: URL | null, command: Exclude<Command,'id'|'weekly'|'mingguan'|'hentimingguan'>, alerts?: Alerts, weekly=false) {
  const channel = channelUrl(env.TG_CHANNEL_URL);
  const app = (text: string, view?: View): Button => {
    if (!base) throw new AppError(503, 'TG_CONFIG_MISSING', 'Invalid Mini App URL');
    const url = new URL(base);
    if (view) url.searchParams.set('view', view);
    return { text, web_app: { url: url.toString() } };
  };
  const views = { wheel: 'Putar & Menang', vouchers: 'Baucar Saya', member: 'Akaun Saya' };
  const viewButton = (view: View) => app(views[view], view);
  const buttons: Button[][] = [];
  const intro = {
    start: '<b>Selamat datang ke EVO Club!</b>\n\nTekan “Buka EVO Club” untuk bermula. Anda boleh memutar roda dahulu. Sahkan nombor telefon dalam masa 30 minit selepas putaran untuk menuntut hadiah.',
    menu: '<b>Menu EVO Club</b>\n\nPilih aktiviti anda.',
    wheel: '<b>Roda bertuah</b>\n\nTekan “Putar &amp; Menang”. Untuk menuntut hadiah percubaan, sahkan nombor telefon dalam masa 30 minit selepas putaran.',
    vouchers: '<b>Baucar Saya</b>\n\nLog masuk untuk melihat syarat dan tarikh luput baucar. Tunjukkan kod penebusan kepada jurujual EVO semasa membeli.',
    member: '<b>Akaun Saya</b>\n\nLog masuk untuk melihat kod ahli dan baki putaran. Tunjukkan kod ahli kepada jurujual EVO selepas pembelian.',
    help: '<b>Bantuan EVO Club</b>\n\nSelepas pembelian, tunjukkan kod ahli kepada jurujual. Kemudian tekan “Kemas kini putaran”. Untuk menebus baucar, buka “Baucar Saya”. Jangan kongsi kod pengesahan log masuk anda.',
    channel: channel ? '<b>Promosi terkini</b>\n\nIkuti saluran rasmi EVO untuk berita dan promosi.' : 'Pautan saluran rasmi EVO belum tersedia. Sila semak semula nanti.',
  };
  const preference = {
    enabled: '<b>Peringatan EVO Club aktif.</b>',
    disabled: '<b>Peringatan EVO Club dimatikan.</b>',
    unlinked: 'Untuk menerima peringatan, log masuk dengan nombor telefon yang disahkan dan pautkan akaun Telegram melalui “Akaun Saya”. Jika sudah dipautkan, taip /notify sekali lagi.',
  };
  const lines = [command === 'notify' || command === 'stop' ? preference[alerts!] : intro[command]];
  if (command === 'start' || command === 'help' || command === 'channel') {
    lines.push('Anda tidak perlu memautkan Telegram atau mengikuti saluran untuk menyertai cabutan.');
  }
  if (['start','menu','help','notify'].includes(command)) lines.push(alertHelp);
  if (weekly && ['start','menu','help','notify'].includes(command)) {
    lines.push('Pilihan tambahan selepas /notify: taip /mingguan untuk melanggan harga bahan api dan kadar tukaran setiap minggu. /hentimingguan untuk berhenti daripada info ini sahaja. /stop menghentikan semua makluman.');
  }
  lines.push('/menu · Menu utama   /help · Bantuan');

  if (command === 'wheel' || command === 'vouchers' || command === 'member') {
    buttons.push([viewButton(command)]);
  } else if (command === 'start' || command === 'menu' || command === 'help') {
    buttons.push([app('Buka EVO Club')], [viewButton('wheel')], [viewButton('vouchers'), viewButton('member')]);
  } else if (alerts === 'unlinked') {
    buttons.push([viewButton('member')]);
  }
  if (channel && ['start', 'menu', 'channel', 'help'].includes(command)) {
    buttons.push([{ text: 'Ikuti saluran rasmi EVO', url: channel }]);
  }
  if (env.TG_SUPPORT_URL && /^https:\/\/wa\.me\/[1-9]\d{7,14}$/.test(env.TG_SUPPORT_URL) &&
      ['start', 'menu', 'help'].includes(command)) {
    buttons.push([{ text: 'Bantuan WhatsApp', url: env.TG_SUPPORT_URL }]);
  }
  if ((command === 'start' || command === 'menu') && !/^YourGrowthBot$/i.test(env.TG_BOT_USERNAME ?? '') && /^[a-z][a-z0-9_]{1,28}bot$/i.test(env.TG_BOT_USERNAME ?? '')) {
    // Only share the public Bot link, never a sales code or a member identifier.
    buttons.push([{ text: 'Kongsi EVO Club', url: 'https://t.me/share/url?url=' + encodeURIComponent('https://t.me/' + env.TG_BOT_USERNAME) }]);
  }
  return { text: lines.join('\n\n'), markup: buttons.length ? { inline_keyboard: buttons } : undefined };
}
