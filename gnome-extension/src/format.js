// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 zickrian

// Text formatting shared by the island's views.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

const dateFormat = options => new Intl.DateTimeFormat('ru-RU', {timeZone: 'UTC', ...options});
const formats = {
    weekday: dateFormat({weekday: 'short'}),
    weekdayLong: dateFormat({weekday: 'long'}),
    dayMonth: dateFormat({day: 'numeric', month: 'long'}),
    dayMonthShort: dateFormat({day: 'numeric', month: 'short'}),
    date: dateFormat({weekday: 'short', day: 'numeric', month: 'short'}),
    month: dateFormat({month: 'long'}),
    percent: new Intl.NumberFormat('ru-RU', {style: 'percent', maximumFractionDigits: 0}),
};
const plurals = new Intl.PluralRules('ru-RU');
let interfaceSettings = null;
// Isle's own choice (Settings → Appearance → Clock): 'system', '24h' or '12h'.
let clockFormat = 'system';
// Settings → Show AM/PM: off, a 12-hour clock shows "8:40" alone.
let showMeridiem = true;

/** Lets go of GNOME's settings once Isle is turned off; they are read again when needed. */
export function release() {
    interfaceSettings = null;
    clockFormat = 'system';
    showMeridiem = true;
}

/** Isle's clock settings, as controller.js reads them: the format, and whether a 12-hour clock shows AM or PM. */
export function setClockFormat(format, meridiem = true) {
    clockFormat = format;
    showMeridiem = meridiem;
}

/** Whether times show with a 12-hour clock: as Isle's setting says, else as GNOME's. */
export function uses12Hour() {
    if (clockFormat === '24h' || clockFormat === '12h')
        return clockFormat === '12h';
    interfaceSettings ??= new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    return interfaceSettings.get_string('clock-format') === '12h';
}

/** The clock's two parts: {time: "14:05"} or, with a 12-hour clock, {time: "2:05", meridiem: "PM"} (none where the
 * language has no such word, or with Show AM/PM off). Two labels show them, the second smaller and dimmer (see
 * stylesheet.css). Times in lists keep AM or PM (`timeOfDay`): "8:00" alone there could be either. */
export function clockParts(dateTime = GLib.DateTime.new_now_local(), twelveHour = uses12Hour()) {
    const time = dateTime.format(twelveHour ? '%l:%M' : '%H:%M').trim();
    const meridiem = twelveHour && showMeridiem ? amPm(dateTime) : '';
    return {time, meridiem};
}

function amPm(dateTime) {
    return dateTime.get_hour() < 12 ? 'AM' : 'PM';
}

/** "14:05", or "2:05 PM" with a 12-hour clock: a time of day that stands alone. */
export function timeOfDay(dateTime) {
    return uses12Hour() ? `${dateTime.format('%l:%M').trim()} ${amPm(dateTime)}` : dateTime.format('%H:%M');
}

/** A shortcut as people write it: "<Super>i" is "Super+I", "<Primary><Alt>space" is "Ctrl+Alt+Space". */
export function shortcutLabel(accelerator) {
    const names = {super: 'Super', primary: 'Ctrl', control: 'Ctrl', ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', meta: 'Meta'};
    const modifiers = [...(accelerator ?? '').matchAll(/<(\w+)>/g)].map(([, name]) => names[name.toLowerCase()] ?? name);
    const key = (accelerator ?? '').replace(/<\w+>/g, '');
    if (!key)
        return '';
    return [...modifiers, key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1)].join('+');
}

/** «вт, 20 окт.», короткая дата для верхней панели. */
export function longDate(dateTime = GLib.DateTime.new_now_local()) {
    return formats.date.format(civilDate(dateTime));
}

/** «вт, 20», рядом с часами свёрнутой панели. */
export function shortDate(dateTime = GLib.DateTime.new_now_local()) {
    return `${weekday(dateTime)}, ${dateTime.get_day_of_month()}`;
}

// Preserve the supplied calendar day regardless of the runtime's time zone.
function civilDate(date) {
    const utc = new Date(0);
    if (date instanceof Date)
        utc.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
    else
        utc.setUTCFullYear(date.get_year(), date.get_month() - 1, date.get_day_of_month());
    return utc;
}

export function weekday(date, long = false) {
    return (long ? formats.weekdayLong : formats.weekday).format(civilDate(date));
}

export function dayMonth(date, short = false) {
    return (short ? formats.dayMonthShort : formats.dayMonth).format(civilDate(date));
}

export function monthName(date) {
    const name = formats.month.format(civilDate(date));
    return name[0].toLocaleUpperCase('ru-RU') + name.slice(1);
}

export function percent(value) {
    return formats.percent.format(value / 100);
}

/** Русские формы счётных существительных: «1 файл», «2 файла», «5 файлов». */
export function countLabel(count, one, few, many) {
    const form = plurals.select(count);
    return `${count}\u00a0${form === 'one' ? one : form === 'few' ? few : many}`;
}

/** Локализованное название периода лимита из протокола фоновой службы. */
export function limitWindow(label) {
    const [window, ...models] = label.split(' · ');
    const count = /^(\d+) (hours|days)$/u.exec(window);
    const translated = count ? count[2] === 'hours'
        ? countLabel(Number(count[1]), 'час', 'часа', 'часов')
        : countLabel(Number(count[1]), 'день', 'дня', 'дней')
        : {Week: 'Неделя', Day: 'День', Month: 'Месяц', Limit: 'Лимит'}[window] ?? window;
    return [translated, ...models].join(' · ');
}

/** Formats a duration as "3:07" or "1:02:07". */
export function duration(ms) {
    const total = Math.max(0, Math.round(ms / 1000));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const seconds = String(total % 60).padStart(2, '0');
    return hours > 0
        ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
        : `${minutes}:${seconds}`;
}

/** Сколько времени прошло: «сейчас», «5 мин», «2 ч» или «пн». */
export function ago(dateTime) {
    const now = GLib.DateTime.new_now_local();
    const minutes = Math.floor(now.difference(dateTime) / 60e6);
    if (minutes < 1)
        return 'сейчас';
    if (minutes < 60)
        return `${minutes}\u00a0мин`;
    if (minutes < 24 * 60)
        return `${Math.floor(minutes / 60)}\u00a0ч`;
    return minutes < 6 * 24 * 60 ? weekday(dateTime) : dayMonth(dateTime, true);
}

/** Длительность в часах и минутах. */
export function hoursMinutes(ms) {
    if (ms < 60000)
        return ms > 0 ? '<1\u00a0мин' : '0\u00a0мин';
    const minutes = Math.round(ms / 60000);
    const hours = Math.floor(minutes / 60);
    if (!hours)
        return `${minutes}\u00a0мин`;
    return minutes % 60 ? `${hours}\u00a0ч ${minutes % 60}\u00a0мин` : `${hours}\u00a0ч`;
}

/** Human name for a pomodoro phase. */
export function phaseName(phase) {
    return {
        idle: 'Готов к сеансу',
        focus: 'Концентрация',
        short_break: 'Короткий перерыв',
        long_break: 'Длинный перерыв',
    }[phase] ?? phase;
}

/** An answer's light Markdown (**bold**, `code`, "- " lists) as plain words on one line, for a single label.
 * A whole answer written as the schema's JSON (`{"say":"…"}`) shows as those words. */
export function answerPlain(text) {
    text = spoken(text);
    return text.split('\n')
        .map(line => line.replace(/^\s*[-*•]\s+/, '• ').replace(/\*\*(.+?)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim())
        .filter(Boolean)
        .join(' ');
}

/** The words of an answer that arrived as `{"say":"…"}`, also inside a ```json fence; else `text`. */
export function spoken(text) {
    const trimmed = text.trim();
    const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
    const body = fenced ? fenced[1] : trimmed;
    if (!body.startsWith('{'))
        return text;
    try {
        const say = JSON.parse(body).say;
        return typeof say === 'string' && say.trim() ? say.trim() : text;
    } catch {
        return text;
    }
}

/** Wall-clock milliseconds, in the same terms as the daemon's timestamps. */
export function nowMs() {
    return Math.floor(GLib.get_real_time() / 1000);
}

/** Days of rest other than Saturday and Sunday, by the region in the locale (0 is Sunday). */
const WEEKENDS = {
    ...Object.fromEntries(['AE', 'BH', 'DZ', 'EG', 'IQ', 'JO', 'KW', 'LY', 'OM', 'QA', 'SA', 'SD', 'SY', 'YE', 'IL']
        .map(region => [region, [5, 6]])),
    IR: [5],
    AF: [4, 5],
};

/** The weekend days (0 is Sunday) where `locale` ("ar_SA.UTF-8") is: Saturday and Sunday unless its region
 * rests otherwise. */
export function weekendDays(locale) {
    const region = locale.match(/^[a-z]{2,3}_([A-Z]{2})/)?.[1];
    return WEEKENDS[region] ?? [0, 6];
}
