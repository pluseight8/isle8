// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 zickrian

// Isle's Settings window: GSettings for the island and the assistant, plus what isled keeps itself
// (clipboard history, AI models, and the timer's lengths when every setting is reset), over D-Bus.

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';
import Pango from 'gi://Pango';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {DesktopAppInfo} from './src/appInfo.js';
import {Bot, COLORS, NATURAL, SHAPES, paletteFor} from './src/bot.js';
import {longDate, weekday} from './src/format.js';
import {paintRim} from './src/glow.js';
import {PROVIDER_ORDER, moveAmong, movePage, pageOrder, storedOrder} from './src/pageOrder.js';
import {listenForSuperV} from './src/shortcutRecorder.js';
import * as WorldClocks from './src/worldClocks.js';

const DAEMON = 'io.github.zickrian.isle.Daemon';
const DAEMON_PATH = '/io/github/zickrian/isle/Daemon';
const POMODORO_INTERFACE = 'io.github.zickrian.isle.Pomodoro1';
const CLIPBOARD_INTERFACE = 'io.github.zickrian.isle.Clipboard1';
const AGENTS_INTERFACE = 'io.github.zickrian.isle.Agents1';
const ASSISTANT_INTERFACE = 'io.github.zickrian.isle.Assistant1';
const PREFERENCES_STYLE = 'isle8-preferences';
const CONTENT_PADDING = 12;
const CONTROL_SPACING = 6;
const PICKER_BUTTON_SIZE = 44;

// Runs in a process of its own when Settings opens, never inside GNOME Shell.
export default class IslePreferences extends ExtensionPreferences {
    // Island, Pages, Alerts, Assistant, AI Usage and About, in that order.
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.title = 'Параметры Isle8';
        window.search_enabled = true;
        window.set_default_size(680, 720);
        usePreferencesFont(window);
        const pages = [this._islandPage(settings, window), this._pagesPage(settings, window),
            this._alertsPage(settings), this._voicePage(settings, window), this._usagePage(settings, window),
            this._aboutPage(settings, window)];
        pages.forEach(page => window.add(page));
        // A page asked for by the island (its Update button: About), once, also while open.
        const showAsked = () => {
            const asked = settings.get_string('prefs-page');
            if (!asked)
                return false;
            settings.reset('prefs-page');
            if (!pages.some(page => page.name === asked))
                return false;
            window.visible_page_name = asked;
            return true;
        };
        // Asked while open (perhaps behind other windows): brought forward too.
        const asked = settings.connect('changed::prefs-page', () => showAsked() && window.present());
        window.connect('close-request', () => {
            settings.disconnect(asked);
            return false;
        });
        showAsked();
    }

    // The version, where to get help, a bug report to paste, and a way back to the defaults.
    _aboutPage(settings, window) {
        const page = new Adw.PreferencesPage({
            title: 'О расширении',
            name: 'about',
            icon_name: 'help-about-symbolic',
            description: 'Островок для GNOME. © 2026 zickrian. Свободное ПО, лицензия GPL.',
        });
        const version = this.metadata['version-name'] ?? '';
        const logo = Gio.File.new_for_path(GLib.build_filenamev([this.path, 'isle-logo.png']));
        const app = new Adw.ActionRow({title: 'Isle8', subtitle: version, use_markup: false});
        app.add_prefix(new Gtk.Image({gicon: new Gio.FileIcon({file: logo}), pixel_size: 48,
            accessible_role: Gtk.AccessibleRole.PRESENTATION}));
        const about = new Adw.PreferencesGroup();
        about.add(app);
        const link = (title, subtitle, url) => {
            const row = new Adw.ActionRow({title, subtitle, activatable: true});
            row.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
            row.connect('activated', () => new Gtk.UriLauncher({uri: url}).launch(window, null, null));
            return row;
        };
        // Whether a newer Isle is out, as isled last found, and the switch for asking.
        for (const row of updateRows(settings, window, version, this.path))
            about.add(row);
        about.add(link('Страница проекта', 'Возможности, установка и обновление', 'https://github.com/pluseight8/isle8'));
        about.add(link('Сообщить о проблеме', 'К сообщению на GitHub можно приложить диагностический отчёт', 'https://github.com/pluseight8/isle8/issues/new/choose'));
        const report = new Adw.ActionRow({title: 'Скопировать диагностику', subtitle: 'Сведения об установке и недавней работе расширения',
            activatable: true});
        report.add_suffix(new Gtk.Image({icon_name: 'edit-copy-symbolic'}));
        report.connect('activated', () => copyReport(window, report));
        about.add(report);
        page.add(about);

        const reset = new Adw.PreferencesGroup({title: 'Настройки'});
        const resetRow = actionRow('Восстановить значения по умолчанию', null, 'Сбросить…', () => confirm(window, {
            heading: 'Сбросить все настройки Isle8?',
            body: 'Настройки вернутся к исходным значениям. Задачи, события, история буфера обмена и файлы сохранятся.',
            action: 'Сбросить',
        }, () => {
            // Not Isle's state: which update was announced, the page asked for, and a focus session's Do Not Disturb.
            const state = ['update-shown', 'prefs-page', 'focus-dnd-owned', 'focus-dnd-declined'];
            for (const key of settings.settings_schema.list_keys().filter(key => !state.includes(key)))
                settings.reset(key);
            // The timer's lengths, kept by isled: an empty config is its defaults.
            Gio.DBus.session.call(DAEMON, DAEMON_PATH, POMODORO_INTERFACE, 'SetConfig', new GLib.Variant('(s)', ['{}']),
                null, Gio.DBusCallFlags.NONE, -1, null, null);
        }));
        reset.add(resetRow);
        page.add(reset);
        return page;
    }

    // AI plan usage: only the providers signed in on this computer are listed.
    _usagePage(settings, window) {
        const page = new Adw.PreferencesPage({title: 'Лимиты ИИ', name: 'usage', icon_name: 'power-profile-performance-symbolic'});
        const found = usageProviders(settings);
        const group = new Adw.PreferencesGroup({
            title: 'Отображение',
            description: found.length
                ? 'Isle8 определяет тарифы по приложениям, в которых вы вошли в аккаунт, и предупреждает об исчерпании лимитов.'
                : 'Войдите в Claude Code, Codex, Grok или Antigravity, чтобы увидеть лимиты.',
        });
        const enabled = switchRow(settings, 'usage-enabled', 'Показывать лимиты ИИ', 'Вкладка с лимитами и предупреждения об их исчерпании');
        group.add(enabled);
        enabled.sensitive = found.length > 0;
        page.add(group);
        if (!found.length)
            return page;
        const follow = row => {
            settings.bind('usage-enabled', row, 'sensitive', Gio.SettingsBindFlags.GET);
            return row;
        };
        for (const {key, title, subtitle} of found)
            group.add(follow(switchRow(settings, key, title, subtitle)));

        const layout = new Adw.PreferencesGroup({title: 'Расположение'});
        layout.add(follow(choiceRow(settings, 'usage-layout', 'Вид списка', 'Когда доступно несколько тарифов', [
            ['single', 'По одному'],
            ['rows', 'Друг под другом'],
            ['columns', 'Рядом'],
        ])));
        page.add(layout);
        // With one plan there is nothing to put in order.
        if (found.length > 1)
            page.add(follow(usageOrderGroup(settings, window, found)));

        const warnings = new Adw.PreferencesGroup({title: 'Предупреждения'});
        const warn = spinRow(settings, 'usage-warn', 'Предупреждать при', 'Доля израсходованного лимита, %', 50, 99);
        const critical = spinRow(settings, 'usage-critical', 'Предупреждать повторно при', 'Доля израсходованного лимита, %', 50, 100);
        // The second warning never comes before the first.
        const ordered = [
            settings.connect('changed::usage-warn', () => {
                if (settings.get_int('usage-critical') < settings.get_int('usage-warn'))
                    settings.set_int('usage-critical', settings.get_int('usage-warn'));
            }),
            settings.connect('changed::usage-critical', () => {
                if (settings.get_int('usage-critical') < settings.get_int('usage-warn'))
                    settings.set_int('usage-warn', settings.get_int('usage-critical'));
            }),
        ];
        window.connect('close-request', () => {
            ordered.forEach(id => settings.disconnect(id));
            return false;
        });
        warnings.add(follow(warn));
        warnings.add(follow(critical));
        page.add(warnings);
        return page;
    }

    // The assistant: which AI and model, speech, the conversation, and its look.
    _voicePage(settings, window) {
        const page = new Adw.PreferencesPage({title: 'Ассистент', name: 'assistant', icon_name: 'audio-input-microphone-symbolic'});
        const installed = AI_PROVIDERS.filter(provider => findProgram(provider.command));
        const group = new Adw.PreferencesGroup({
            title: 'Голосовой ассистент',
            description: 'Речь распознаётся на этом компьютере. Текст запроса отправляется выбранному поставщику ИИ.',
        });
        group.add(switchRow(settings, 'voice-assistant', 'ИИ-ассистент',
            'Открывается кнопкой на островке или сочетанием клавиш'));
        const shortcut = shortcutRow(settings, 'voice-shortcut', 'Сочетание клавиш', 'Открывает ассистента и включает микрофон');
        settings.bind('voice-assistant', shortcut, 'sensitive', Gio.SettingsBindFlags.GET);
        group.add(shortcut);

        // Automatic is the first signed in, else the first installed: as isled picks (brain.rs `pick`).
        const automatic = installed.find(p => signedIn(p.id)) ?? installed[0];
        // Only the AIs installed here are offered; with none, the assistant says how to get one.
        const provider = choiceRow(settings, 'voice-provider', 'Поставщик', installed.length
            ? 'Использует вашу учётную запись'
            : 'Установите Claude Code, Codex, Grok, opencode, Pi или Antigravity (agy) и войдите в аккаунт', [
            ['auto', automatic ? `Автоматически (${automatic.name})` : 'Нет установленных поставщиков'],
            ...installed.map(({id, name}) => [id, name]),
        ]);
        // A long list (opencode's, every provider's models) can be searched by name; a long name wraps.
        const model = new Adw.ComboRow({title: 'Модель', use_markup: false, factory: valueItem(), list_factory: wrappingItems(),
            expression: new Gtk.PropertyExpression(Gtk.StringObject, null, 'string')});
        let modelChoices = [];
        let modelKey = null;
        // Swapping the list moves the selection; that must not write a model of its own.
        let syncing = false;
        const syncModel = () => {
            syncing = true;
            try {
                fillModel();
            } finally {
                syncing = false;
            }
        };
        // Each AI's plan and the models it allows, as isled last found them (`Assistant1.Models`).
        const catalog = new ModelCatalog(settings);
        const fillModel = () => {
            const wanted = settings.get_string('voice-provider');
            const current = installed.find(p => p.id === wanted) ?? automatic;
            model.visible = Boolean(current);
            if (!current)
                return;
            modelKey = current.modelKey;
            const entry = catalog.of(current.id);
            let value = settings.get_string(modelKey);
            // Only what the plan allows; until isled has asked, just the AI's own default.
            const def = entry?.default_name ? `По умолчанию (${entry.default_name})` : `По умолчанию в ${current.name}`;
            modelChoices = [['', def], ...(entry?.models ?? []).map(({id, name}) => [id, name])];
            // agy's efforts are models of their own, and Isle offers each at medium only: a pick from before
            // at another effort shows as its medium, which isled already answers with. Only a pick writes it.
            const medium = current.id === 'agy' ? value.replace(/-(none|minimal|low|high|xhigh|max)$/, '-medium') : value;
            if (medium !== value && modelChoices.some(([id]) => id === medium))
                value = medium;
            // A pick the plan no longer allows stays (it comes back once allowed), marked as not used now.
            if (!modelChoices.some(([id]) => id === value)) {
                const known = entry?.models?.length > 0;
                // opencode's ids are "provider/model", as opencode spells them.
                const shown = current.noPlan ? value : value[0].toUpperCase() + value.slice(1);
                // opencode has no plan: a model its providers no longer list is just not there now.
                const missing = current.noPlan ? 'сейчас недоступна' : 'недоступна на вашем тарифе';
                modelChoices.push([value, known ? `${shown} · ${missing}` : shown]);
            }
            // "Claude Max", "ChatGPT Plus"; a plan that names its AI already as it is ("SuperGrok").
            const named = current.planName && entry?.plan?.toLowerCase().includes(current.planName.toLowerCase());
            const plan = named ? entry.plan : [current.planName, entry?.plan].filter(Boolean).join(' ');
            const about = entry?.plan ? `${plan} · ${current.about}` : current.about[0].toUpperCase() + current.about.slice(1);
            const checking = current.noPlan ? 'Поиск моделей ваших поставщиков…' : 'Проверка моделей, доступных на вашем тарифе…';
            model.subtitle = entry || catalog.loaded ? about : checking;
            model.enable_search = modelChoices.length > 12;
            model.model = Gtk.StringList.new(modelChoices.map(([, label]) => label));
            model.selected = Math.max(0, modelChoices.findIndex(([id]) => id === value));
        };
        model.connect('notify::selected', () => {
            if (syncing)
                return;
            const value = modelChoices[model.selected]?.[0];
            if (modelKey && value !== undefined && value !== settings.get_string(modelKey))
                settings.set_string(modelKey, value);
        });
        // The AI, or its model set elsewhere (the assistant itself, Reset all settings): the row follows.
        const followModel = key => {
            if (key === modelKey && modelChoices[model.selected]?.[0] !== settings.get_string(key))
                syncModel();
        };
        const changed = [settings.connect('changed::voice-provider', syncModel),
            ...AI_PROVIDERS.map(p => settings.connect(`changed::${p.modelKey}`, (_settings, key) => followModel(key)))];
        catalog.connect(syncModel);
        // Closed, not just destroyed: the settings' handler would keep the row (and this) alive.
        window.connect('close-request', () => {
            changed.forEach(id => settings.disconnect(id));
            catalog.destroy();
            return false;
        });
        syncModel();

        const options = [provider, model];
        options.push(choiceRow(settings, 'voice-speech-model', 'Распознавание речи', 'Крупные модели точнее, но медленнее. Модель загружается один раз', [
            ['tiny', 'Tiny (44 МБ)'],
            ['base', 'Base (82 МБ)'],
            ['small', 'Small (265 МБ)'],
            ['medium', 'Medium (823 МБ)'],
        ]));
        options.push(choiceRow(settings, 'voice-language', 'Язык речи', null, [
            ['', 'Определять автоматически'],
            ['ru', 'Русский'],
            ['ru,en', 'Русский или английский'],
            ['id,en', 'Индонезийский или английский'],
            ['id', 'Индонезийский'],
            ['en', 'Английский'],
        ]));
        options.push(choiceRow(settings, 'voice-keep-chat', 'Хранить историю диалога', 'По истечении срока удаляются диалог и его локальная копия у поставщика', [
            ['day', 'До полуночи'],
            ['idle-2h', '2 часа бездействия'],
            ['idle-30m', '30 минут бездействия'],
        ]));
        const clearChat = actionRow('История диалога', 'Удаляет диалог и его локальную копию у поставщика',
            'Очистить…', () => confirm(window, {
            heading: 'Очистить историю диалога?',
            body: 'Диалог будет удалён из Isle8 и локальной истории поставщика ИИ.',
            action: 'Очистить',
        }, () => Gio.DBus.session.call(DAEMON, DAEMON_PATH, ASSISTANT_INTERFACE, 'ClearChat', null, null,
            Gio.DBusCallFlags.NONE, -1, null, null)));
        options.push(clearChat);
        options.push(switchRow(settings, 'voice-use-selection', 'Использовать выделенный текст',
            'Передавать выделенный текст ассистенту, кроме текста в терминалах и менеджерах паролей'));
        options.push(switchRow(settings, 'voice-read-notifications', 'Читать уведомления',
            'Давать ассистенту доступ к недавним уведомлениям по запросу'));
        for (const row of options) {
            settings.bind('voice-assistant', row, 'sensitive', Gio.SettingsBindFlags.GET);
            group.add(row);
        }
        page.add(group);
        const look = lookGroup(settings);
        settings.bind('voice-assistant', look, 'sensitive', Gio.SettingsBindFlags.GET);
        page.add(look);

        const notes = new Adw.PreferencesGroup({
            title: 'О поставщиках ИИ',
            description: 'Claude Code и Codex используют ваш тариф Claude или ChatGPT. opencode и Pi используют подключённых ' +
                'в них поставщиков. Для Antigravity требуется официальное приложение agy. Перед выполнением команд и ' +
                'изменением файлов Isle8 запрашивает подтверждение.',
        });
        page.add(notes);
        return page;
    }

    // Each page's own settings: the tabs and their shortcuts, then the timer, the clipboard, app usage and the
    // world clocks.
    _pagesPage(settings, window) {
        const page = new Adw.PreferencesPage({title: 'Вкладки', name: 'pages', icon_name: 'view-grid-symbolic'});
        page.add(pagesGroup(settings, window));
        page.add(shortcutsGroup(settings));
        this._addTimer(page, settings);
        this._addClipboard(page, settings, window);
        page.add(appUsageGroup(settings, window));
        page.add(worldClocksGroup(settings, window));
        return page;
    }

    // What shows in the island on its own: notifications, the system's, music's, the calendar's, calls and agents.
    _alertsPage(settings) {
        const page = new Adw.PreferencesPage({title: 'События', name: 'alerts', icon_name: 'preferences-system-notifications-symbolic'});

        const notes = new Adw.PreferencesGroup({title: 'Уведомления'});
        // On: in the island; off: left to GNOME's own banners (`gnome-banners`).
        const notifications = new Adw.SwitchRow({title: 'Уведомления',
            subtitle: 'Показывать уведомления приложений и их действия на островке'});
        settings.bind('gnome-banners', notifications, 'active', Gio.SettingsBindFlags.INVERT_BOOLEAN);
        notes.add(notifications);
        const showFor = choiceRow(settings, 'notification-seconds', 'Длительность показа',
            'Наведение указателя приостанавливает отсчёт',
            [4, 5, 6, 7, 8].map(seconds => [seconds, `${seconds} с`]));
        settings.bind('gnome-banners', showFor, 'sensitive',
            Gio.SettingsBindFlags.GET | Gio.SettingsBindFlags.INVERT_BOOLEAN);
        notes.add(showFor);
        notes.add(switchRow(settings, 'alerts-over-fullscreen', 'Поверх полноэкранных приложений',
            'Показывать события сразу, даже во время просмотра видео или игры'));
        notes.add(switchRow(settings, 'tall-notifications', 'Высокая вкладка',
            'На вкладке «Уведомления» помещается больше записей'));
        page.add(notes);

        const system = new Adw.PreferencesGroup({title: 'Система'});
        system.add(switchRow(settings, 'replace-osd', 'Громкость и яркость', 'Показывать индикаторы на островке вместо центра экрана'));
        system.add(switchRow(settings, 'alert-power', 'Зарядка и аккумулятор', 'Подключение и отключение питания, полный и низкий заряд'));
        system.add(switchRow(settings, 'alert-network', 'Сеть', 'При разрыве соединения'));
        system.add(switchRow(settings, 'alert-bluetooth', 'Bluetooth', 'При подключении устройства с указанием уровня заряда'));
        system.add(switchRow(settings, 'alert-bluetooth-battery', 'Заряд Bluetooth-устройств',
            'Предупреждения при 20, 10 и 5 %'));
        system.add(switchRow(settings, 'alert-caps-lock', 'Caps Lock', 'При включении и выключении'));
        page.add(system);

        const music = new Adw.PreferencesGroup({title: 'Музыка'});
        music.add(switchRow(settings, 'track-peek', 'Смена композиции', 'На несколько секунд показывать название новой композиции'));
        music.add(switchRow(settings, 'lyrics-online', 'Тексты песен', 'Искать текст текущей песни в LRCLIB'));
        const netease = switchRow(settings, 'lyrics-netease', 'Искать тексты также в NetEase',
            'Если текста нет в LRCLIB, отправляет название песни и имя исполнителя на music.163.com');
        settings.bind('lyrics-online', netease, 'sensitive', Gio.SettingsBindFlags.GET);
        music.add(netease);
        music.add(seekbarWaveRow(settings));
        page.add(music);

        const calendar = new Adw.PreferencesGroup({title: 'Календарь и таймер'});
        calendar.add(switchRow(settings, 'event-alerts', 'События календаря',
            'Напоминать о событиях и показывать кнопку входа в Meet, Zoom или Teams'));
        const eventMinutes = spinRow(settings, 'event-alert-minutes', 'Минут до события', null, 1, 60);
        settings.bind('event-alerts', eventMinutes, 'sensitive', Gio.SettingsBindFlags.GET);
        calendar.add(eventMinutes);
        calendar.add(switchRow(settings, 'chimes', 'Звуки', 'Звук при завершении сеанса или перерыва, а также для напоминаний'));
        page.add(calendar);

        const calls = new Adw.PreferencesGroup({
            title: 'Вызовы',
            description: 'Вызовы в WhatsApp, Telegram, Meet и других приложениях и браузерах.',
        });
        calls.add(switchRow(settings, 'call-activity', 'Вызовы на островке', 'Длительность вызова, управление микрофоном и переход к вызову'));
        const preview = switchRow(settings, 'call-preview', 'Предпросмотр видео',
            'Показывать видео участников вызова на открытом островке');
        settings.bind('call-activity', preview, 'sensitive', Gio.SettingsBindFlags.GET);
        calls.add(preview);
        page.add(calls);

        // Only the AIs found on this computer; none, and the group is not there at all.
        const agents = agentsFound();
        if (agents.length) {
            const agentGroup = new Adw.PreferencesGroup({
                title: 'ИИ-агенты',
                description: 'Оповещения о запросах и завершении работы подключённых агентов.',
            });
            for (const {provider, title, subtitle, hooked} of agents) {
                const key = `agent-alerts-${provider}`;
                const row = switchRow(settings, key, title, subtitle);
                // On, yet isled could not put the hook in (the AI's settings file had a mistake, say): the switch
                // stays as the user set it, and the row says why nothing comes.
                if (settings.get_boolean(key) && !hooked)
                    row.subtitle = `Не удалось подключиться к ${title}. Проверьте настройки агента`;
                // Turned off or on here, it is tried again, and the island says how it went.
                const changed = settings.connect(`changed::${key}`, () => (row.subtitle = subtitle));
                row.connect('destroy', () => settings.disconnect(changed));
                agentGroup.add(row);
            }
            page.add(agentGroup);
        }
        return page;
    }

    // History on or off, clearing it, and the apps whose copies are never kept.
    _addClipboard(page, settings, window) {
        const history = new Adw.PreferencesGroup({
            title: 'Буфер обмена',
            description: 'История хранится на этом компьютере.',
        });
        const keep = switchRow(settings, 'clipboard-history', 'Сохранять историю буфера обмена',
            'Хранить скопированный текст, ссылки, изображения и файлы. Пароли из менеджеров паролей пропускаются.');
        history.add(keep);
        // Its shortcut is set with the others' (Shortcuts, above), so a page never has two: said here.
        const describe = () => {
            const off = settings.get_strv('hidden-pages').includes('shelf');
            keep.sensitive = !off;
            const shortcut = superVPage(settings) === 'shelf' && !settings.get_strv('shortcut-shelf').length ? 'Super+V'
                : settings.get_strv('shortcut-shelf')[0] ? Gtk.accelerator_get_label(...parsedAccelerator(settings.get_strv('shortcut-shelf')[0]))
                    : null;
            history.description = off ? 'Включите «Полку» в разделе «Порядок вкладок», чтобы сохранять историю.'
                : shortcut ? `${shortcut} открывает «Полку». История хранится на этом компьютере.`
                    : 'Назначьте клавиши в разделе «Сочетания клавиш». История хранится на этом компьютере.';
        };
        const described = ['hidden-pages', 'super-v', 'shortcut-shelf'].map(key => settings.connect(`changed::${key}`, describe));
        window.connect('close-request', () => {
            described.forEach(id => settings.disconnect(id));
            return false;
        });
        describe();
        history.add(actionRow('История буфера обмена', 'Закреплённые записи сохранятся',
            'Очистить…', () => confirmClear(window)));
        page.add(history);

        const ignored = new Adw.PreferencesGroup({
            title: 'Исключения буфера обмена',
            description: 'Известные менеджеры паролей уже в списке.',
        });
        page.add(ignored);
        fillIgnoredApps(ignored, settings);
    }

    // How the island looks, its clock, the top bar round it, and how it behaves.
    _islandPage(settings, window) {
        const page = new Adw.PreferencesPage({title: 'Вид', name: 'appearance', icon_name: 'preferences-desktop-appearance-symbolic'});

        const look = new Adw.PreferencesGroup({title: 'Оформление'});
        const clock = new Adw.PreferencesGroup({title: 'Часы'});
        const bar = new Adw.PreferencesGroup({title: 'Верхняя панель'});
        const behaviour = new Adw.PreferencesGroup({title: 'Поведение'});
        look.add(choiceRow(settings, 'island-theme', 'Тема островка',
            'Можно следовать теме GNOME. Высокая контрастность имеет приоритет', [
            ['system', 'Как в системе'],
            ['light', 'Светлая'],
            ['dark', 'Тёмная'],
            ['black', 'Чёрный'],
            ['glass', 'Стекло'],
            ['clear', 'Прозрачное стекло'],
        ]));
        look.add(glassRow(settings, window));
        look.add(choiceRow(settings, 'island-shape', 'Форма', 'Примыкает к верхней панели или расположен отдельно', [
            ['notch', 'Вырез'],
            ['pill', 'Капсула'],
        ]));
        bar.add(switchRow(settings, 'top-bar-color', 'Менять цвет верхней панели',
            'Использовать оформление верхней панели Isle8'));
        bar.add(topBarRow(settings, window));
        bar.add(blackBesideWindowsRow(settings, window));
        look.add(choiceRow(settings, 'open-size', 'Размер', 'Меняет размер островка, текста и значков', [
            ['standard', 'Обычный'],
            ['large', 'Крупный'],
        ]));
        look.add(switchRow(settings, 'island-in-top-bar', 'Островок внутри верхней панели',
            'В свёрнутом виде островок оставляет место для окон'));
        // One of the two, as the notch sits: below the bar, or inside it. A pill sizes itself.
        const depth = spinRow(settings, 'notch-depth', 'Высота островка', 'Высота от верхней панели до края свёрнутого островка, в пикселях', 24, 40);
        look.add(depth);
        const gap = switchRow(settings, 'notch-gap', 'Отступ под островком',
            'Добавить промежуток между свёрнутым островком и окнами');
        look.add(gap);
        const byShape = () => {
            const notch = settings.get_string('island-shape') === 'notch';
            const inBar = settings.get_boolean('island-in-top-bar');
            depth.visible = notch && !inBar;
            gap.visible = notch && inBar;
        };
        const shapeChanged = ['island-shape', 'island-in-top-bar'].map(key => settings.connect(`changed::${key}`, byShape));
        window.connect('close-request', () => {
            shapeChanged.forEach(id => settings.disconnect(id));
            return false;
        });
        byShape();
        // Every clock row together: the format, then the island's clock, then the top bar's.
        clock.add(choiceRow(settings, 'clock-format', 'Формат времени', 'Для всех часов на островке', [
            ['system', 'Как в GNOME'],
            ['24h', '24-часовой (20:40)'],
            ['12h', '12-часовой (8:40 PM)'],
        ]));
        clock.add(meridiemRow(settings));
        clock.add(switchRow(settings, 'island-clock', 'Часы на островке',
            'Показывать время в свёрнутом островке'));
        const date = switchRow(settings, 'clock-date', 'Показывать дату', 'Например, «пт, 6» рядом со временем');
        settings.bind('island-clock', date, 'sensitive', Gio.SettingsBindFlags.GET);
        clock.add(date);
        clock.add(switchRow(settings, 'compact-song-title', 'Название композиции на островке',
            'Во время воспроизведения заменяет часы названием композиции и исполнителем'));
        clock.add(choiceRow(settings, 'top-bar-clock', 'Часы в верхней панели',
            'Дополнительные часы у края панели открывают календарь нажатием', [
                ['off', 'Выключено'],
                ['left', 'Слева'],
                ['right', 'Справа'],
            ]));
        clock.add(barClockShowsRow(settings));
        behaviour.add(choiceRow(settings, 'open-on', 'Открытие', 'Как раскрывать свёрнутый островок', [
            ['hover', 'При наведении'],
            ['click', 'При нажатии'],
        ]));
        const delay = Adw.SpinRow.new_with_range(60, 1000, 20);
        delay.title = 'Задержка открытия';
        delay.subtitle = 'В миллисекундах';
        settings.bind('hover-delay', delay, 'value', Gio.SettingsBindFlags.DEFAULT);
        const byHover = () => (delay.sensitive = settings.get_string('open-on') === 'hover');
        const openOnChanged = settings.connect('changed::open-on', byHover);
        delay.connect('destroy', () => settings.disconnect(openOnChanged));
        byHover();
        behaviour.add(delay);
        behaviour.add(switchRow(settings, 'hover-tabs', 'Переключать вкладки при наведении',
            'Открывать вкладку, когда указатель находится над ней'));
        behaviour.add(choiceRow(settings, 'auto-hide', 'Автоматическое скрытие', 'Скрывать свёрнутый островок до наведения указателя или появления события', [
            ['off', 'Выключено'],
            ['always', 'Всегда'],
            ['top-bar', 'Вместе с верхней панелью'],
            ['windows', 'Рядом с окнами'],
        ]));
        // The wait only counts where the island hides on its own: not with a bar that hides.
        const hideDelay = spinRow(settings, 'auto-hide-delay', 'Скрывать через', 'Секунды после ухода указателя с островка', 1, 60);
        const waits = () => (hideDelay.sensitive = ['always', 'windows'].includes(settings.get_string('auto-hide')));
        const waitsChanged = settings.connect('changed::auto-hide', waits);
        hideDelay.connect('destroy', () => settings.disconnect(waitsChanged));
        waits();
        behaviour.add(hideDelay);
        behaviour.add(switchRow(settings, 'reveal-in-fullscreen', 'Показывать в полноэкранном режиме',
            'Открывать островок при наведении на верхний край экрана'));
        behaviour.add(switchRow(settings, 'privacy-indicators', 'Индикаторы конфиденциальности', 'Отмечать работу камеры, микрофона и демонстрации экрана'));
        behaviour.add(choiceRow(settings, 'island-monitor', 'Монитор', 'Где показывать островок при нескольких мониторах', [
            ['primary', 'Основной монитор'],
            ['active', 'Активный монитор'],
            ['all', 'Все мониторы'],
        ]));
        page.add(look);
        page.add(clock);
        page.add(bar);
        page.add(behaviour);
        return page;
    }

    // What a focus session does besides counting. Its lengths, how many sessions make a round and what starts on
    // its own are set on the Timer page itself (More), so the timer is set in one place.
    _addTimer(page, settings) {
        const group = new Adw.PreferencesGroup({
            title: 'Таймер',
            description: 'Длительность сеансов и автозапуск настраиваются в меню вкладки «Таймер».',
        });
        group.add(switchRow(settings, 'focus-dnd', 'Режим «Не беспокоить» во время сеанса',
            'Приостанавливать уведомления до окончания сеанса концентрации'));
        page.add(group);
    }
}

function usePreferencesFont(window) {
    const display = window.get_display();
    const provider = new Gtk.CssProvider();
    provider.load_from_string(`.${PREFERENCES_STYLE} { font-family: "Adwaita Sans", sans-serif; }`);
    window.add_css_class(PREFERENCES_STYLE);
    Gtk.StyleContext.add_provider_for_display(display, provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION);

    // GTK's native color chooser creates its own transient toplevel.
    const toplevels = Gtk.Window.get_toplevels();
    let styleSource = 0;
    const changed = toplevels.connect('items-changed', () => {
        if (styleSource)
            return;
        styleSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            styleSource = 0;
            for (let index = 0; index < toplevels.get_n_items(); index++) {
                const child = toplevels.get_item(index);
                if (child.get_transient_for() === window)
                    child.add_css_class(PREFERENCES_STYLE);
            }
            return GLib.SOURCE_REMOVE;
        });
    });
    window.connect('close-request', () => {
        toplevels.disconnect(changed);
        if (styleSource)
            GLib.Source.remove(styleSource);
        Gtk.StyleContext.remove_provider_for_display(display, provider);
        return false;
    });
}

/** The assistant's shape and colours as Settings has them (see bot.js). */
function lookOf(settings, shape = settings.get_string('bot-shape')) {
    return {shape, palette: paletteFor(settings.get_string('bot-color'), settings.get_string('bot-glow'), shape)};
}

/** A Gdk.RGBA as "#rrggbb", as the colour keys store it. */
const hexOf = rgba => `#${[rgba.red, rgba.green, rgba.blue].map(v => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;

/** A still copy of the assistant `size` px big, redrawn by `update(look)`. */
function botTile(size, look) {
    const area = new Gtk.DrawingArea({content_width: size, content_height: size});
    let bot = null;
    const update = next => {
        bot = new Bot(next);
        bot.holdEyes();
        for (let t = 1 / 30; t <= 0.7; t += 1 / 30)
            bot.step(t, {x: 0.12, y: 0.06});
        area.queue_draw();
    };
    area.set_draw_func((_area, cr) => bot.paint(cr, size));
    update(look);
    return {area, update};
}

// The choices wrap when the preferences window narrows.
function pickerRow(settings, key, title, choices, {custom = null, perLine = 8, least = 4} = {}) {
    const row = new Adw.ExpanderRow({title, expanded: true});
    const flow = new Gtk.FlowBox({
        selection_mode: Gtk.SelectionMode.NONE,
        homogeneous: true,
        max_children_per_line: perLine,
        min_children_per_line: least,
        column_spacing: CONTROL_SPACING,
        row_spacing: CONTROL_SPACING,
        margin_top: CONTENT_PADDING,
        margin_bottom: CONTENT_PADDING,
        margin_start: CONTENT_PADDING,
        margin_end: CONTENT_PADDING,
    });
    const buttons = [];
    let syncing = false;
    for (const [value, child, tooltip] of choices) {
        const button = new Gtk.ToggleButton({
            child, css_classes: ['flat'], tooltip_text: tooltip, halign: Gtk.Align.CENTER, group: buttons[0] ?? null,
            width_request: PICKER_BUTTON_SIZE, height_request: PICKER_BUTTON_SIZE,
        });
        button.update_property([Gtk.AccessibleProperty.LABEL], [tooltip]);
        button.connect('toggled', () => {
            if (!syncing && button.active && settings.get_string(key) !== value)
                settings.set_string(key, value);
        });
        buttons.push(button);
        flow.append(button);
    }
    if (custom)
        flow.append(custom);
    const sync = () => {
        syncing = true;
        const index = choices.findIndex(([value]) => value === settings.get_string(key));
        if (index >= 0)
            buttons[index].active = true;
        else
            buttons.forEach(button => (button.active = false));
        syncing = false;
    };
    const changed = settings.connect(`changed::${key}`, sync);
    row.connect('destroy', () => settings.disconnect(changed));
    sync();
    row.add_row(flow);
    return row;
}

// The assistant's look: a live preview of it in the island's pill (listening, thinking, glad), its shape,
// its colour and the light it brings to the island.
function lookGroup(settings) {
    const group = new Adw.PreferencesGroup({title: 'Оформление', description: 'Форма, цвет и подсветка ассистента.'});
    let bot = new Bot(lookOf(settings));
    const cache = {};
    const motion = {time: 0, level: 0};
    const stage = new Gtk.DrawingArea({
        content_width: 48, content_height: 48, accessible_role: Gtk.AccessibleRole.PRESENTATION,
    });
    const previewRow = new Adw.ActionRow({title: 'Предпросмотр ассистента', subtitle: 'Ассистент готов'});
    previewRow.add_prefix(stage);
    stage.set_draw_func((_area, cr, width, height) => {
        const r = 10;
        cr.save();
        paintRim(cr, {left: 0, right: width, top: 0, radius: r}, height, bot.palette.glow, motion, 1, cache);
        cr.restore();
        cr.translate((width - 40) / 2, (height - 40) / 2);
        bot.paint(cr, 40);
    });
    // A little play, over and over: it listens to you speak, thinks, then is glad it got it done.
    let start = null;
    let form = null;
    let tickId = 0;
    const gtkSettings = Gtk.Settings.get_default();
    const animate = (area, clock) => {
        const now = clock.get_frame_time() / 1e6;
        start ??= now;
        const t = now - start, at = t % 10;
        const [next, caption] = at < 4.5 ? ['listening', 'Слушаю…'] : at < 7 ? ['thinking', 'Обрабатываю запрос…']
            : ['success', 'Готово'];
        if (next !== form) {
            form = next;
            bot.setForm(form);
            previewRow.subtitle = caption;
        }
        const speaking = at > 0.8 && at < 3.6 ? Math.max(0, Math.sin(at * 9) * 0.5 + Math.sin(at * 3.7) * 0.4) : 0;
        motion.level = form === 'listening' ? speaking : form === 'thinking' ? 0.34 + 0.08 * Math.sin(t * 1.8) : 0.15;
        motion.time = t * (form === 'thinking' ? 1.6 : 1);
        bot.step(t, null, form === 'listening' ? speaking : 0);
        area.queue_draw();
        return GLib.SOURCE_CONTINUE;
    };
    const still = () => {
        start = null;
        form = null;
        motion.level = 0;
        motion.time = 0;
        bot = new Bot(lookOf(settings));
        bot.holdEyes();
        for (let t = 1 / 30; t <= 0.7; t += 1 / 30)
            bot.step(t, {x: 0.12, y: 0.06});
        previewRow.subtitle = 'Ассистент готов';
        stage.queue_draw();
    };
    const syncMotion = () => {
        if (gtkSettings.gtk_enable_animations) {
            if (!tickId)
                tickId = stage.add_tick_callback(animate);
        } else {
            if (tickId)
                stage.remove_tick_callback(tickId);
            tickId = 0;
            still();
        }
    };
    const motionChanged = gtkSettings.connect('notify::gtk-enable-animations', syncMotion);
    stage.connect('destroy', () => gtkSettings.disconnect(motionChanged));
    syncMotion();
    group.add(previewRow);

    const tiles = [];
    const shapes = pickerRow(settings, 'bot-shape', 'Форма', Object.entries(SHAPES).map(([shape, {label}]) => {
        const tile = botTile(34, lookOf(settings, shape));
        tiles.push([shape, tile]);
        return [shape, tile.area, label];
    }), {perLine: 8, least: 4});
    group.add(shapes);

    // A colour of your own: the picker's own button, showing the colour once there is one.
    const customTile = botTile(26, {shape: 'circle', palette: paletteFor(settings.get_string('bot-color'))});
    const customIcon = new Gtk.Image({icon_name: 'color-select-symbolic', pixel_size: 18});
    const customColor = new Gtk.ToggleButton({css_classes: ['flat'], tooltip_text: 'Свой цвет', halign: Gtk.Align.CENTER,
        width_request: PICKER_BUTTON_SIZE, height_request: PICKER_BUTTON_SIZE});
    customColor.update_property([Gtk.AccessibleProperty.LABEL], ['Свой цвет']);
    const syncCustom = () => {
        const color = settings.get_string('bot-color');
        const own = color.startsWith('#');
        if (own)
            customTile.update({shape: 'circle', palette: paletteFor(color)});
        customColor.child = own ? customTile.area : customIcon;
        customColor.active = own;
    };
    customColor.connect('clicked', () => {
        syncCustom();
        const initial = new Gdk.RGBA();
        initial.parse(settings.get_string('bot-color').startsWith('#') ? settings.get_string('bot-color') : '#8e7dff');
        new Gtk.ColorDialog({title: 'Цвет ассистента', with_alpha: false}).choose_rgba(customColor.get_root(), initial, null,
            (dialog, result) => {
                try {
                    settings.set_string('bot-color', hexOf(dialog.choose_rgba_finish(result)));
                } catch {
                    // Cancelled: as it was.
                }
            });
    });
    // Each shape's own colours: shown on the shape picked, or on one that has some while a round one is picked.
    const naturalLook = () => {
        const shape = SHAPES[settings.get_string('bot-shape')]?.natural ? settings.get_string('bot-shape') : 'sprout';
        return {shape, palette: paletteFor(NATURAL, 'match', shape)};
    };
    const naturalTile = botTile(26, naturalLook());
    const colors = pickerRow(settings, 'bot-color', 'Цвет', [
        [NATURAL, naturalTile.area, 'Естественные цвета фигуры'],
        ...Object.entries(COLORS).map(([color, {label}]) => [color, botTile(26, {shape: 'circle', palette: paletteFor(color)}).area, label]),
    ], {custom: customColor, perLine: 6, least: 4});
    syncCustom();
    group.add(colors);

    const glow = new Adw.ComboRow({title: 'Подсветка', subtitle: 'Свечение по краю островка',
        model: Gtk.StringList.new(['В цвет ассистента', 'Классическая', 'Своя'])});
    const glowColor = new Gtk.ColorDialogButton({dialog: new Gtk.ColorDialog({title: 'Цвет подсветки', with_alpha: false}),
        valign: Gtk.Align.CENTER});
    glowColor.update_property([Gtk.AccessibleProperty.LABEL], ['Цвет подсветки']);
    glow.add_suffix(glowColor);
    let syncingGlow = false;
    const syncGlow = () => {
        syncingGlow = true;
        const value = settings.get_string('bot-glow');
        glow.selected = value === 'match' ? 0 : value === 'classic' ? 1 : 2;
        glowColor.visible = glow.selected === 2;
        if (value.startsWith('#')) {
            const rgba = new Gdk.RGBA();
            rgba.parse(value);
            glowColor.rgba = rgba;
        }
        syncingGlow = false;
    };
    glow.connect('notify::selected', () => {
        if (syncingGlow)
            return;
        settings.set_string('bot-glow', ['match', 'classic', hexOf(glowColor.rgba)][glow.selected]);
    });
    glowColor.connect('notify::rgba', () => {
        if (!syncingGlow && glow.selected === 2)
            settings.set_string('bot-glow', hexOf(glowColor.rgba));
    });
    group.add(glow);

    // Each change shows at once: the preview morphs, the tiles take the new colour.
    const changed = ['bot-shape', 'bot-color', 'bot-glow'].map(key => settings.connect(`changed::${key}`, () => {
        if (gtkSettings.gtk_enable_animations) {
            const look = lookOf(settings);
            bot.palette = look.palette;
            bot.setShape(look.shape);
        } else {
            still();
        }
        for (const [shape, tile] of tiles)
            tile.update(lookOf(settings, shape));
        naturalTile.update(naturalLook());
        syncCustom();
        syncGlow();
        stage.queue_draw();
    }));
    group.connect('destroy', () => changed.forEach(id => settings.disconnect(id)));
    syncGlow();
    return group;
}

/** The AI agents isled found installed: `{provider, title, subtitle, hooked}` each. */
function agentsFound() {
    let agents = {};
    try {
        const proxy = Gio.DBusProxy.new_for_bus_sync(Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE,
            null, DAEMON, DAEMON_PATH, AGENTS_INTERFACE, null);
        agents = JSON.parse(proxy.get_cached_property('Agents')?.unpack() ?? '{}');
    } catch (e) {
        console.warn(`Isle: could not ask which AI agents are installed: ${e.message}`);
    }
    return [
        {provider: 'claude', title: 'Claude Code', subtitle: 'Запросы разрешений и уведомления о завершении работы'},
        {provider: 'codex', title: 'Codex', subtitle: 'Запросы и завершение работы. В Codex введите /hooks и разрешите интеграцию'},
    ].filter(({provider}) => agents[provider]?.found).map(agent => ({...agent, hooked: Boolean(agents[agent.provider].hooked)}));
}

/** A switch bound to a boolean key. */
function switchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function actionRow(title, subtitle, label, onClick) {
    const row = new Adw.ActionRow({title, subtitle});
    const button = new Gtk.Button({label, valign: Gtk.Align.CENTER});
    button.connect('clicked', onClick);
    row.add_suffix(button);
    row.activatable_widget = button;
    return row;
}

function iconButton(iconName, label) {
    const button = new Gtk.Button({icon_name: iconName, valign: Gtk.Align.CENTER, css_classes: ['flat'], tooltip_text: label});
    button.update_property([Gtk.AccessibleProperty.LABEL], [label]);
    return button;
}

/** How dark the Glass look is, Clear to Dark; shown only while the island is glass. */
function glassRow(settings, window) {
    const row = new Adw.ActionRow({title: 'Затемнение стекла'});
    const scale = new Gtk.Scale({
        adjustment: new Gtk.Adjustment({lower: 0, upper: 100, step_increment: 5, page_increment: 25}),
        draw_value: false, width_request: 100, valign: Gtk.Align.CENTER,
    });
    scale.update_property([Gtk.AccessibleProperty.LABEL], ['Затемнение стекла, %']);
    row.add_suffix(scale);
    row.activatable_widget = scale;
    const describe = value => {
        row.subtitle = value <= 0 ? 'Прозрачное стекло'
            : value >= 100 ? 'Тёмное матовое стекло' : `Затемнение ${value} %`;
    };
    let syncing = false;
    scale.connect('value-changed', () => {
        if (syncing)
            return;
        // Stored in steps of 5; the knob stays under the pointer meanwhile.
        const value = Math.round(scale.get_value() / 5) * 5;
        describe(value);
        if (settings.get_int('glass-tint') !== value)
            settings.set_int('glass-tint', value);
    });
    const style = Adw.StyleManager.get_default();
    const sync = () => {
        const value = settings.get_int('glass-tint');
        if (Math.round(scale.get_value() / 5) * 5 !== value) {
            syncing = true;
            scale.set_value(value);
            syncing = false;
        }
        describe(value);
        row.visible = !style.high_contrast && settings.get_string('island-theme') === 'glass';
    };
    const changed = ['glass-tint', 'island-theme'].map(key => settings.connect(`changed::${key}`, sync));
    const contrastChanged = style.connect('notify::high-contrast', sync);
    window.connect('close-request', () => {
        changed.forEach(id => settings.disconnect(id));
        style.disconnect(contrastChanged);
        return false;
    });
    sync();
    return row;
}

/** The top bar beside the island, from glass to black, on a slider. */
function topBarRow(settings, window) {
    const row = new Adw.ActionRow({title: 'Непрозрачность панели'});
    const scale = new Gtk.Scale({
        adjustment: new Gtk.Adjustment({lower: 0, upper: 100, step_increment: 5, page_increment: 25}),
        draw_value: false, width_request: 100, valign: Gtk.Align.CENTER,
    });
    scale.add_mark(50, Gtk.PositionType.BOTTOM, null);
    scale.update_property([Gtk.AccessibleProperty.LABEL], ['Непрозрачность верхней панели, %']);
    row.add_suffix(scale);
    row.activatable_widget = scale;
    // Unset, the older Glass or Black choice says (as TopBar.opacity in shell.js).
    const current = () => settings.get_user_value('top-bar-opacity') ? settings.get_int('top-bar-opacity')
        : settings.get_string('top-bar-style') === 'black' ? 100 : 0;
    const describe = value => {
        row.subtitle = value <= 0 ? 'Прозрачное стекло' : value >= 100 ? 'Островок сливается с верхней панелью'
            : `Непрозрачность ${value} %`;
    };
    let syncing = false;
    scale.connect('value-changed', () => {
        if (syncing)
            return;
        // Stored in steps of 5; the knob stays under the pointer meanwhile.
        const value = Math.round(scale.get_value() / 5) * 5;
        describe(value);
        settings.set_int('top-bar-opacity', value);
        // Kept in step, for anything that still reads the older choice.
        const style = value >= 100 ? 'black' : 'glass';
        if (settings.get_string('top-bar-style') !== style)
            settings.set_string('top-bar-style', style);
    });
    const sync = () => {
        // Moved only for a change from elsewhere: the step the knob is in already is this one.
        if (Math.round(scale.get_value() / 5) * 5 !== current()) {
            syncing = true;
            scale.set_value(current());
            syncing = false;
        }
        describe(current());
        // Isle's colour only: left to others, the slider has nothing to set.
        row.sensitive = settings.get_boolean('top-bar-color');
    };
    const changed = ['top-bar-opacity', 'top-bar-style', 'top-bar-color'].map(key => settings.connect(`changed::${key}`, sync));
    window.connect('close-request', () => {
        changed.forEach(id => settings.disconnect(id));
        return false;
    });
    sync();
    return row;
}

/** What Isle's clock in the top bar shows, each choice with an example of now in the chosen time format; shown only
 * while that clock is on. */
function barClockShowsRow(settings) {
    const gnome = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const examples = () => {
        const now = GLib.DateTime.new_now_local();
        const day = weekday(new Date(now.to_unix() * 1000));
        const date = longDate(now);
        const showMeridiem = settings.get_boolean('clock-meridiem');
        const time = sampleTime(now, useTwelveHour(settings, gnome), showMeridiem);
        return [
            ['time', `Время · ${time}`],
            ['day', `День недели и время · ${day}, ${time}`],
            ['date', `Дата и время · ${date}, ${time}`],
            ['date-only', `Только дата · ${date}`],
        ];
    };
    const row = choiceRow(settings, 'top-bar-clock-shows', 'Содержимое часов на панели',
        'Часы скрываются, когда на панели мало места', examples,
        [[settings, 'clock-format'], [settings, 'clock-meridiem'], [gnome, 'clock-format']]);
    const byClock = () => (row.visible = settings.get_string('top-bar-clock') !== 'off');
    const changed = settings.connect('changed::top-bar-clock', byClock);
    row.connect('destroy', () => settings.disconnect(changed));
    byClock();
    return row;
}

/** Whether the bar turns black beside a window that reaches it; only for a bar that is not black already. */
function blackBesideWindowsRow(settings, window) {
    const row = switchRow(settings, 'top-bar-black-with-windows', 'Чёрная панель у окна',
        'Верхняя панель становится чёрной, когда её касается окно');
    // Unset, the older Glass or Black choice says (as TopBar.opacity in shell.js).
    const sync = () => {
        const opacity = settings.get_user_value('top-bar-opacity') ? settings.get_int('top-bar-opacity')
            : settings.get_string('top-bar-style') === 'black' ? 100 : 0;
        row.sensitive = opacity < 100 && settings.get_boolean('top-bar-color');
    };
    const changed = ['top-bar-opacity', 'top-bar-style', 'top-bar-color'].map(key => settings.connect(`changed::${key}`, sync));
    window.connect('close-request', () => {
        changed.forEach(id => settings.disconnect(id));
        return false;
    });
    sync();
    return row;
}

/** The open island's pages that can be left out, in tab order, with what goes with each. */
const PAGES = [
    ['music', 'Музыка', 'audio-x-generic-symbolic', 'Проигрыватель, текст песни и текущая композиция на свёрнутом островке'],
    ['notifications', 'Уведомления', 'preferences-system-notifications-symbolic', 'История уведомлений с отметкой о непрочитанных'],
    ['focus', 'Таймер', 'alarm-symbolic', 'Сеансы концентрации и перерывы по методу Pomodoro'],
    ['reminders', 'Напоминания', 'object-select-symbolic', 'Список дел'],
    ['shelf', 'Полка', 'edit-paste-symbolic', 'История буфера обмена (Super+V), хранилище файлов и обмен с телефоном'],
    ['calendar', 'Календарь', 'x-office-calendar-symbolic', 'События месяца и мировые часы'],
];

/** The pages a shortcut of their own may open from anywhere, as the controller's SHORTCUT_PAGES, with their names. */
const SHORTCUT_PAGES = [...PAGES.map(([name, title, iconName]) => [name, title, iconName]),
    ['apps', 'Приложения', 'view-app-grid-symbolic'], ['devices', 'Устройства', 'bluetooth-active-symbolic'],
    ['usage', 'Лимиты ИИ', 'power-profile-performance-symbolic']];

/** A shortcut per page, none at first: GNOME's own shortcuts keep their keys (see `shortcutRow`). */
function shortcutsGroup(settings) {
    const group = new Adw.PreferencesGroup({
        title: 'Сочетания клавиш',
        description: 'Глобальное сочетание открывает и закрывает вкладку. Super+V можно назначить «Полке» или «Календарю». На открытом островке вкладки переключаются с помощью Ctrl+Tab или Ctrl+1–9.',
    });
    for (const [name, title, iconName] of SHORTCUT_PAGES) {
        const row = SUPER_V_PAGES[name] ? superVPageRow(settings, name, title) : shortcutRow(settings, `shortcut-${name}`, title, null);
        row.add_prefix(new Gtk.Image({icon_name: iconName}));
        group.add(row);
    }
    return group;
}

/** The pages GNOME's calendar shortcut (Super+V, Super+M) may open, as the `super-v` setting names them. */
const SUPER_V_PAGES = {shelf: 'isle', calendar: 'calendar'};

/** Which of SUPER_V_PAGES Super+V opens now ('gnome', from before, is the calendar), or null when it opens none. */
function superVPage(settings) {
    const setting = settings.get_string('super-v');
    return setting === 'none' ? null : setting === 'isle' ? 'shelf' : 'calendar';
}

/** Whether `accelerator` is GNOME's calendar shortcut, which Isle takes (Super+V, Super+M). */
function isSuperV(accelerator) {
    const gnome = new Gio.Settings({schema_id: 'org.gnome.shell.keybindings'}).get_strv('toggle-message-tray');
    const [keyval, modifiers] = parsedAccelerator(accelerator);
    return gnome.some(other => {
        const [otherKey, otherModifiers] = parsedAccelerator(other);
        return otherKey === keyval && otherModifiers === modifiers;
    });
}

/** Gives `page` (one of SUPER_V_PAGES) `accelerator` ('' for none), one shortcut a page: Super+V taken from the other
 * page, or, given another, Super+V taken off it. Why it wasn't, or null. */
function setPageShortcut(settings, page, accelerator) {
    const key = `shortcut-${page}`;
    if (accelerator && isSuperV(accelerator)) {
        settings.set_strv(key, []);
        settings.set_string('super-v', SUPER_V_PAGES[page]);
        return null;
    }
    const taken = accelerator && shortcutTakenBy(accelerator, settings, key);
    if (taken)
        return shortcutConflict(accelerator, taken);
    settings.set_strv(key, accelerator ? [accelerator] : []);
    // Another shortcut takes Super+V's place on this page: Super+V opens nothing until given again. Taking its own
    // off leaves Super+V where it is.
    if (accelerator && superVPage(settings) === page)
        settings.set_string('super-v', 'none');
    return null;
}

/** The Shelf's or the Calendar's shortcut, one shortcut a page: Super+V shows on the page it opens. Given another,
 * that page lets Super+V go to the other one (Clipboard, or Calendar); given Super+V, it takes it from the other. The
 * Clipboard page's Super+V choice is the same setting. */
function superVPageRow(settings, name, title) {
    const key = `shortcut-${name}`;
    const row = new Adw.ActionRow({title, activatable: true});
    const shown = new Gtk.ShortcutLabel({disabled_text: 'Выключено', valign: Gtk.Align.CENTER});
    // Takes off what it shows: its own shortcut, or else Super+V (which then opens nothing, until given again).
    const remove = removeButton(() => {
        if (settings.get_strv(key).length)
            setPageShortcut(settings, name, '');
        else
            settings.set_string('super-v', 'none');
    });
    const sync = () => {
        const own = settings.get_strv(key)[0] ?? '';
        const superV = superVPage(settings) === name;
        shown.accelerator = own || (superV ? '<Super>v' : '');
        remove.visible = Boolean(own) || superV;
        // Both set (each page given its own): Super+V still opens one of them, said here.
        row.subtitle = own && superV ? 'Также открывается по Super+V' : '';
    };
    const changed = ['super-v', key].map(changedKey => settings.connect(`changed::${changedKey}`, sync));
    row.connect('destroy', () => changed.forEach(id => settings.disconnect(id)));
    sync();
    row.add_suffix(shown);
    row.add_suffix(remove);
    row.connect('activated', () => recordShortcut(row.get_root(), accelerator => {
        const problem = setPageShortcut(settings, name, accelerator);
        if (problem)
            row.get_root()?.add_toast?.(new Adw.Toast({title: problem}));
    }, {superV: true}));
    return row;
}

/** A switch per page, in tab order, with arrows to move each tab; the last one on can't be turned off, so the island
 * always has a page. */
function pagesGroup(settings, window) {
    const group = new Adw.PreferencesGroup({title: 'Порядок вкладок',
        description: 'Вкладки идут слева направо в порядке этого списка. Меню строки меняет порядок, переключатель управляет видимостью.'});
    const rows = PAGES.map(([name, title, iconName, subtitle]) => {
        const row = new Adw.SwitchRow({title, subtitle});
        row.add_prefix(new Gtk.Image({icon_name: iconName}));
        row.connect('notify::active', () => {
            const hidden = settings.get_strv('hidden-pages').filter(other => other !== name);
            if (!row.active)
                hidden.push(name);
            if (hidden.join() !== settings.get_strv('hidden-pages').join())
                settings.set_strv('hidden-pages', hidden);
        });
        return [name, row];
    });
    // The Apps, Devices and Usage pages' own switches, here too, so every tab is in one place.
    const apps = switchRow(settings, 'app-usage', 'Приложения', 'Время в каждом приложении хранится на этом компьютере 30 дней');
    apps.add_prefix(new Gtk.Image({icon_name: 'view-app-grid-symbolic'}));
    const devices = switchRow(settings, 'devices-page', 'Устройства',
        'Устройства Bluetooth и заряд их аккумуляторов. Вкладка видна при подключении устройства');
    devices.add_prefix(new Gtk.Image({icon_name: 'bluetooth-active-symbolic'}));
    const usage = switchRow(settings, 'usage-enabled', 'Лимиты ИИ', 'Лимиты тарифов ИИ и предупреждения об их исчерпании');
    usage.add_prefix(new Gtk.Image({icon_name: 'power-profile-performance-symbolic'}));
    // Only its switch goes grey: its tab can still be moved meanwhile.
    if (!usageProviders(settings).length) {
        lockSwitch(usage, true);
        usage.subtitle = 'Войдите к поставщику ИИ, чтобы увидеть лимиты';
    }
    // Not a page but the ✦ beside the tabs: turning it off is how to use Isle without any AI.
    const assistant = switchRow(settings, 'voice-assistant', 'ИИ-ассистент', 'Кнопка на открытом островке и сочетание клавиш');
    assistant.add_prefix(new Gtk.Image({icon_name: 'audio-input-microphone-symbolic'}));

    // Every tab has a reorder menu. The assistant stays last.
    const byName = new Map([...rows, ['apps', apps], ['devices', devices], ['usage', usage]]);
    const order = () => pageOrder(settings.get_strv('page-order'));
    const reorderActions = new Map();
    for (const [name, row] of byName) {
        const label = `Порядок вкладки «${row.title}»`;
        const menu = new Gio.Menu();
        menu.append('Переместить выше', 'reorder.earlier');
        menu.append('Переместить ниже', 'reorder.later');
        const button = new Gtk.MenuButton({icon_name: 'view-more-symbolic', css_classes: ['flat'],
            valign: Gtk.Align.CENTER, tooltip_text: label, menu_model: menu});
        button.update_property([Gtk.AccessibleProperty.LABEL], [label]);
        const actions = new Gio.SimpleActionGroup();
        const move = (step, actionName) => {
            const action = new Gio.SimpleAction({name: actionName});
            action.connect('activate', () => {
                button.popdown();
                settings.set_strv('page-order', storedOrder(movePage(order(), name, step)));
                button.grab_focus();
            });
            actions.add_action(action);
            return action;
        };
        const earlier = move(-1, 'earlier');
        const later = move(1, 'later');
        row.insert_action_group('reorder', actions);
        row.add_suffix(button);
        // Keep the switch after the menu.
        const toggle = row.activatable_widget;
        const box = toggle?.get_parent();
        if (box && box.get_last_child() !== toggle)
            toggle.insert_after(box, box.get_last_child());
        reorderActions.set(name, {earlier, later});
    }
    const reset = new Gtk.Button({label: 'Восстановить порядок', css_classes: ['flat'], valign: Gtk.Align.CENTER,
        tooltip_text: 'Восстановить исходный порядок вкладок'});
    reset.connect('clicked', () => settings.reset('page-order'));
    group.header_suffix = reset;
    const laidOut = [];
    const layOut = () => {
        const wanted = [...order().map(name => byName.get(name)), assistant];
        if (wanted.every((row, at) => laidOut[at] === row))
            return;
        laidOut.forEach(row => group.remove(row));
        wanted.forEach(row => group.add(row));
        laidOut.splice(0, laidOut.length, ...wanted);
    };
    const syncOrder = () => {
        const current = order();
        current.forEach((name, at) => {
            const {earlier, later} = reorderActions.get(name);
            earlier.enabled = at > 0;
            later.enabled = at < current.length - 1;
        });
        reset.visible = settings.get_strv('page-order').length > 0;
        layOut();
    };
    syncOrder();
    const orderChanged = settings.connect('changed::page-order', syncOrder);
    const sync = () => {
        const hidden = settings.get_strv('hidden-pages');
        const shown = rows.filter(([name]) => !hidden.includes(name));
        for (const [name, row] of rows) {
            row.active = !hidden.includes(name);
            const last = shown.length === 1 && row.active;
            lockSwitch(row, last);
            row.subtitle = last ? 'Островку нужна хотя бы одна вкладка' : PAGES.find(([page]) => page === name)[3];
        }
    };
    const changed = settings.connect('changed::hidden-pages', sync);
    window.connect('close-request', () => {
        settings.disconnect(changed);
        settings.disconnect(orderChanged);
        return false;
    });
    sync();
    return group;
}

/** The plans found, in the Usage page's order, with arrows to move each; top here shows first there. */
function usageOrderGroup(settings, window, found) {
    const group = new Adw.PreferencesGroup({title: 'Порядок',
        description: 'Порядок тарифов на вкладке «Лимиты ИИ».'});
    const ids = found.map(({key}) => key.replace('usage-', ''));
    const order = () => pageOrder(settings.get_strv('usage-order'), PROVIDER_ORDER);
    const rows = new Map();
    for (const {key, title} of found) {
        const id = key.replace('usage-', '');
        const row = new Adw.ActionRow({title});
        const move = (step, iconName, tooltip) => {
            const button = iconButton(iconName, `${tooltip} («${title}»)`);
            button.connect('clicked', () => {
                // Among the plans listed here; one not signed in now keeps its place.
                settings.set_strv('usage-order', storedOrder(moveAmong(order(), ids, id, step), PROVIDER_ORDER));
                const {earlier, later} = rows.get(id);
                (button.sensitive ? button : step < 0 ? later : earlier).grab_focus();
            });
            row.add_suffix(button);
            return button;
        };
        rows.set(id, {row, earlier: move(-1, 'go-up-symbolic', 'Переместить выше'), later: move(1, 'go-down-symbolic', 'Переместить ниже')});
    }
    const reset = new Gtk.Button({label: 'Восстановить порядок', css_classes: ['flat'], valign: Gtk.Align.CENTER,
        tooltip_text: 'Восстановить исходный порядок тарифов'});
    reset.connect('clicked', () => settings.reset('usage-order'));
    group.header_suffix = reset;
    const laidOut = [];
    const sync = () => {
        const shown = order().filter(id => rows.has(id));
        shown.forEach((id, at) => {
            rows.get(id).earlier.sensitive = at > 0;
            rows.get(id).later.sensitive = at < shown.length - 1;
        });
        reset.visible = settings.get_strv('usage-order').length > 0;
        const wanted = shown.map(id => rows.get(id).row);
        if (wanted.every((row, at) => laidOut[at] === row))
            return;
        laidOut.forEach(row => group.remove(row));
        wanted.forEach(row => group.add(row));
        laidOut.splice(0, laidOut.length, ...wanted);
    };
    sync();
    const changed = settings.connect('changed::usage-order', sync);
    window.connect('close-request', () => {
        settings.disconnect(changed);
        return false;
    });
    return group;
}

/** Greys out `row`'s switch alone (`locked`), so it can't be turned, its arrows still working. */
function lockSwitch(row, locked) {
    row.activatable_widget.sensitive = !locked;
    row.activatable = !locked;
}

/** What the Apps page keeps, and a way to forget it; its switch is with the other pages. */
function appUsageGroup(settings, window) {
    const group = new Adw.PreferencesGroup({
        title: 'Приложения',
        description: 'Вкладка учитывает время, пока окно приложения активно. Через пять минут бездействия отсчёт приостанавливается, если экран может погаснуть.',
    });
    group.add(actionRow('Статистика использования', 'Удалить данные за все дни', 'Очистить…', () => confirm(window, {
        heading: 'Очистить статистику приложений?',
        body: 'Время использования всех приложений будет удалено без возможности восстановления.',
        action: 'Очистить',
    }, () => settings.set_boolean('app-usage-clear', true))));
    return group;
}

/** GNOME's World Clocks: the cities, each with its time and a remove button, and a search to add one. */
function worldClocksGroup(settings, window) {
    const shell = WorldClocks.shellSettings();
    const group = new Adw.PreferencesGroup({
        title: 'Мировые часы',
        description: 'Список городов общий с календарём GNOME и приложением «Часы».',
    });
    const show = switchRow(settings, 'world-clocks', 'Показывать мировые часы', 'Под событиями дня на вкладке «Календарь»');
    group.add(show);
    if (!shell) {
        show.sensitive = false;
        show.subtitle = 'Мировые часы GNOME недоступны';
        return group;
    }
    // ButtonRow since libadwaita 1.6 (GNOME 47).
    const add = Adw.ButtonRow ? new Adw.ButtonRow({title: 'Добавить город…', start_icon_name: 'list-add-symbolic'})
        : new Adw.ActionRow({title: 'Добавить город…', activatable: true});
    if (!Adw.ButtonRow)
        add.add_prefix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
    add.connect('activated', () => chooseCity(group.get_root(), location => {
        const cities = WorldClocks.readCities(shell).map(city => city.location);
        if (!cities.some(other => other.equal(location)))
            WorldClocks.writeCities(shell, [...cities, location]);
    }));
    let rows = [];
    /** Each row's time and day, written again each minute while Settings is open. */
    let ticks = [];
    const refresh = () => {
        rows.forEach(row => group.remove(row));
        const cities = WorldClocks.readCities(shell);
        ticks = [];
        rows = cities.map(({location, name, timezone}) => {
            const country = location.get_country_name?.() ?? '';
            const row = new Adw.ActionRow({title: name, use_markup: false});
            const time = new Gtk.Label({css_classes: ['numeric', 'dim-label'], valign: Gtk.Align.CENTER});
            row.add_suffix(time);
            const tick = () => {
                const now = GLib.DateTime.new_now_local();
                const when = [WorldClocks.dayText(timezone, now), WorldClocks.offsetText(timezone, now) || 'Местное время совпадает']
                    .filter(Boolean).join(' · ');
                row.subtitle = [country, when].filter(Boolean).join(' · ');
                time.label = sampleTime(now.to_timezone(timezone), useTwelveHour(settings));
            };
            tick();
            ticks.push(tick);
            const remove = iconButton('list-remove-symbolic', `Удалить город «${name}»`);
            remove.connect('clicked', () => WorldClocks.writeCities(shell,
                WorldClocks.readCities(shell).map(city => city.location).filter(other => !other.equal(location))));
            row.add_suffix(remove);
            settings.bind('world-clocks', row, 'sensitive', Gio.SettingsBindFlags.GET);
            return row;
        });
        group.remove(add);
        rows.forEach(row => group.add(row));
        group.add(add);
    };
    group.add(add);
    settings.bind('world-clocks', add, 'sensitive', Gio.SettingsBindFlags.GET);
    const changed = shell.connect('changed::locations', refresh);
    // Isle's 12/24-hour setting changed: the times again now, not at the next minute.
    const clockChanged = settings.connect('changed::clock-format', () => ticks.forEach(tick => tick()));
    // At each minute's turn by the clock, so a suspend or a changed clock is caught up at the next.
    let timer = 0;
    const next = () => {
        timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, (60 - GLib.DateTime.new_now_local().get_second()) * 1000 + 50, () => {
            ticks.forEach(tick => tick());
            next();
            return GLib.SOURCE_REMOVE;
        });
    };
    next();
    window.connect('close-request', () => {
        shell.disconnect(changed);
        settings.disconnect(clockChanged);
        GLib.Source.remove(timer);
        return false;
    });
    refresh();
    return group;
}

/** Show AM/PM, there only while the clock is 12-hour: Isle's choice, or GNOME's with As GNOME. */
function meridiemRow(settings) {
    const row = switchRow(settings, 'clock-meridiem', 'Показывать AM/PM', 'Для 12-часовых часов на островке и верхней панели');
    const gnome = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
    const sync = () => (row.visible = useTwelveHour(settings, gnome));
    const changed = [[settings, settings.connect('changed::clock-format', sync)], [gnome, gnome.connect('changed::clock-format', sync)]];
    row.connect('destroy', () => changed.forEach(([source, id]) => source.disconnect(id)));
    sync();
    return row;
}

/** Whether times show with a 12-hour clock: as Isle's Clock setting says, else as GNOME's clock. */
function useTwelveHour(settings, gnome = null) {
    const format = settings.get_string('clock-format');
    if (format !== 'system')
        return format === '12h';
    return (gnome ?? new Gio.Settings({schema_id: 'org.gnome.desktop.interface'})).get_string('clock-format') === '12h';
}

function sampleTime(dateTime, twelveHour, showMeridiem = true) {
    const time = dateTime.format(twelveHour ? '%l:%M' : '%H:%M').trim();
    return twelveHour && showMeridiem ? `${time} ${dateTime.get_hour() < 12 ? 'AM' : 'PM'}` : time;
}

/** A dialog to search GNOME's list of cities; `onPick` gets the one chosen. */
function chooseCity(window, onPick) {
    const cities = WorldClocks.allCities();
    const dialog = new Adw.Dialog({title: 'Добавить город', content_width: 420, content_height: 480,
        css_classes: [PREFERENCES_STYLE]});
    const view = new Adw.ToolbarView();
    view.add_top_bar(new Adw.HeaderBar());
    const box = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: CONTENT_PADDING,
        margin_start: CONTENT_PADDING,
        margin_end: CONTENT_PADDING,
        margin_top: CONTENT_PADDING,
        margin_bottom: CONTENT_PADDING,
    });
    const search = new Gtk.SearchEntry({placeholder_text: 'Поиск города'});
    search.update_property([Gtk.AccessibleProperty.LABEL], ['Поиск города']);
    box.append(search);
    const list = new Gtk.ListBox({css_classes: ['boxed-list'], selection_mode: Gtk.SelectionMode.NONE, valign: Gtk.Align.START});
    const scroller = new Gtk.ScrolledWindow({child: list, vexpand: true, hscrollbar_policy: Gtk.PolicyType.NEVER});
    box.append(scroller);
    const empty = new Adw.StatusPage({icon_name: 'find-location-symbolic', title: 'Поиск города',
        description: 'Введите название города, например «Москва» или «Токио»', vexpand: true});
    box.append(empty);
    view.set_content(box);
    dialog.set_child(view);
    const fill = () => {
        list.remove_all();
        const query = search.text.trim().toLowerCase();
        // Names starting with what was typed first: "par" finds Paris before Parramatta's suburbs.
        const starts = city => city.name.toLowerCase().startsWith(query);
        const found = query ? cities.filter(city => city.search.includes(query))
            .sort((a, b) => starts(b) - starts(a)).slice(0, 40) : [];
        for (const city of found) {
            const row = new Adw.ActionRow({title: city.name, subtitle: city.place, activatable: true, use_markup: false});
            row.connect('activated', () => {
                onPick(city.location);
                dialog.close();
            });
            list.append(row);
        }
        scroller.visible = found.length > 0;
        empty.visible = found.length === 0;
        empty.title = query ? 'Города не найдены' : 'Поиск города';
        empty.description = query ? 'Проверьте написание или поищите город рядом' : 'Введите название города, например «Москва» или «Токио»';
    };
    search.connect('search-changed', fill);
    fill();
    dialog.set_focus(search);
    dialog.present(window);
}

/** The AI CLIs the voice assistant can ask, in the order "Automatic" tries them, signed-in ones first (as isled does). */
const AI_PROVIDERS = [
    {id: 'claude', name: 'Claude Code', planName: 'Claude', command: 'claude', modelKey: 'voice-claude-model',
        about: 'модели Claude'},
    {id: 'codex', name: 'Codex (ChatGPT)', planName: 'ChatGPT', command: 'codex', modelKey: 'voice-codex-model',
        about: 'модели ChatGPT для быстрых ответов'},
    {id: 'grok', name: 'Grok', planName: 'Grok', command: 'grok', modelKey: 'voice-grok-model',
        about: 'модели Grok для быстрых ответов'},
    // Its plan is named whole ("OpenCode Go", "Free models"); its list: recent, free and plan models.
    {id: 'opencode', name: 'opencode', planName: '', command: 'opencode', modelKey: 'voice-opencode-model',
        about: 'недавние модели opencode, а также бесплатные модели и модели ваших поставщиков', noPlan: true},
    // Pi (#64) has no plan of its own: the models of the providers signed in to in Pi, or with an API key.
    {id: 'pi', name: 'Pi', planName: '', command: 'pi', modelKey: 'voice-pi-model',
        about: 'модели поставщиков, к которым подключён Pi', noPlan: true},
    {id: 'agy', name: 'Antigravity', planName: 'Antigravity', command: 'agy', modelKey: 'voice-agy-model',
        about: 'модели Antigravity'},
];

/** isled's `Models`: per AI `{plan, default, default_name, models: [{id, name}]}`, followed while Settings is open. */
class ModelCatalog {
    /** Reads the property now and follows its changes. */
    constructor(settings) {
        this._settings = settings;
        this._models = {};
        this._callbacks = [];
        this._subscription = Gio.DBus.session.signal_subscribe(DAEMON, 'org.freedesktop.DBus.Properties',
            'PropertiesChanged', DAEMON_PATH, ASSISTANT_INTERFACE, Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                const models = params.deepUnpack()[1].Models?.deepUnpack();
                if (models !== undefined)
                    this._set(models);
            });
        Gio.DBus.session.call(DAEMON, DAEMON_PATH, 'org.freedesktop.DBus.Properties', 'Get',
            new GLib.Variant('(ss)', [ASSISTANT_INTERFACE, 'Models']), null, Gio.DBusCallFlags.NONE, -1, null,
            (conn, result) => {
                try {
                    this._set(conn.call_finish(result).deepUnpack()[0].deepUnpack());
                } catch {
                    // An isled from before 1.4 (or none): Settings offers only each AI's own default.
                    this._set('{}');
                }
            });
        // The plan may have changed since: isled asks again, and the list follows. With the assistant
        // off Isle asks no AI, so only once it is turned on.
        this._assistantChanged = settings.connect('changed::voice-assistant', () => this._refresh());
        this._refresh();
    }

    /** Has isled ask each AI again, only with the assistant on. */
    _refresh() {
        if (this._settings.get_boolean('voice-assistant')) {
            Gio.DBus.session.call(DAEMON, DAEMON_PATH, ASSISTANT_INTERFACE, 'RefreshModels', null, null,
                Gio.DBusCallFlags.NONE, -1, null, null);
        }
    }

    /** Whether isled answered (or isn't there to): no more waiting for it. */
    get loaded() {
        return this._loaded ?? false;
    }

    /** Bad JSON counts as nothing known. */
    _set(json) {
        this._loaded = true;
        try {
            this._models = JSON.parse(json) ?? {};
        } catch {
            this._models = {};
        }
        this._callbacks.forEach(callback => callback());
    }

    /** AI `id`'s entry, or null. */
    of(id) {
        return this._models[id] ?? null;
    }

    /** Called on every change; no disconnect, `destroy` drops them all. */
    connect(callback) {
        this._callbacks.push(callback);
    }

    /** Must run when the window closes, or the D-Bus handler keeps it alive. */
    destroy() {
        Gio.DBus.session.signal_unsubscribe(this._subscription);
        this._settings.disconnect(this._assistantChanged);
        this._callbacks = [];
    }
}

/** Where Claude Code keeps its settings and sign-in: `$CLAUDE_CONFIG_DIR`, else ~/.claude. */
function claudeConfigDir() {
    return GLib.getenv('CLAUDE_CONFIG_DIR') || GLib.build_filenamev([GLib.get_home_dir(), '.claude']);
}

/** The user's own Codex home: `$CODEX_HOME`, else ~/.codex. */
function codexHome() {
    return GLib.getenv('CODEX_HOME') || GLib.build_filenamev([GLib.get_home_dir(), '.codex']);
}

/** The user's own Grok home: `$GROK_HOME`, else ~/.grok. */
function grokHome() {
    return GLib.getenv('GROK_HOME') || GLib.build_filenamev([GLib.get_home_dir(), '.grok']);
}

/** Whether AI `id` has a sign-in, checked as isled does (brain.rs `signed_in`). */
/** Whether the user signed in to agy, as isled tells (assistant/agy.rs, keyring.rs): a file before agy 1.5 (before
 * 1.4, and since), the desktop's keyring from 1.5 on. Only whether its item is there is asked, never its secret. */
function agySignedIn() {
    const home = GLib.get_home_dir();
    if (['.gemini/antigravity-cli/antigravity-oauth-token', '.gemini/jetski-standalone-oauth-token']
        .some(login => GLib.file_test(GLib.build_filenamev([home, login]), GLib.FileTest.EXISTS)))
        return true;
    try {
        const [unlocked, locked] = Gio.DBus.session.call_sync('org.freedesktop.secrets', '/org/freedesktop/secrets',
            'org.freedesktop.Secret.Service', 'SearchItems',
            new GLib.Variant('(a{ss})', [{service: 'gemini', username: 'antigravity'}]),
            new GLib.VariantType('(aoao)'), Gio.DBusCallFlags.NONE, 2000, null).deepUnpack();
        return unlocked.length + locked.length > 0;
    } catch {
        // No keyring on this desktop.
        return false;
    }
}

function signedIn(id) {
    const exists = (...parts) => GLib.file_test(GLib.build_filenamev(parts), GLib.FileTest.EXISTS);
    const env = name => Boolean(GLib.getenv(name));
    switch (id) {
    case 'claude': {
        if (exists(claudeConfigDir(), '.credentials.json') ||
            ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'].some(env))
            return true;
        // An API key or a cloud set in its settings.json.
        try {
            const [, bytes] = GLib.file_get_contents(GLib.build_filenamev([claudeConfigDir(), 'settings.json']));
            const json = JSON.parse(new TextDecoder().decode(bytes));
            const kept = JSON.stringify(['env', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'forceLoginMethod']
                .filter(key => key in json).map(key => [key, json[key]]));
            return ['apiKeyHelper', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_'].some(key => kept.includes(key));
        } catch {
            return false;
        }
    }
    case 'codex':
        return exists(codexHome(), 'auth.json') || env('OPENAI_API_KEY');
    case 'grok': {
        if (env('XAI_API_KEY'))
            return true;
        // As isled reads it (grok.rs `sign_in_from`): an entry with a token and a user id.
        try {
            const [, bytes] = GLib.file_get_contents(GLib.build_filenamev([grokHome(), 'auth.json']));
            const auth = JSON.parse(new TextDecoder().decode(bytes)) ?? {};
            return Object.values(auth).some(entry => entry?.key && entry?.user_id);
        } catch {
            return false;
        }
    }
    case 'opencode': {
        // As isled counts them: API keys and OAuth sign-ins, never an empty file.
        try {
            const [, bytes] = GLib.file_get_contents(GLib.build_filenamev([GLib.get_user_data_dir(), 'opencode', 'auth.json']));
            const auth = JSON.parse(new TextDecoder().decode(bytes)) ?? {};
            return Object.values(auth).some(entry => ['api', 'oauth'].includes(entry?.type));
        } catch {
            return false;
        }
    }
    case 'pi': {
        // As isled counts it (pi.rs `signed_in`): a sign-in or key it keeps, a provider of your own, an API key.
        const dir = GLib.getenv('PI_CODING_AGENT_DIR') || GLib.build_filenamev([GLib.get_home_dir(), '.pi', 'agent']);
        if (exists(dir, 'models.json') || ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY',
            'XAI_API_KEY', 'GROQ_API_KEY', 'DEEPSEEK_API_KEY', 'MISTRAL_API_KEY', 'CEREBRAS_API_KEY', 'OPENCODE_API_KEY'].some(env))
            return true;
        try {
            const [, bytes] = GLib.file_get_contents(GLib.build_filenamev([dir, 'auth.json']));
            return Object.keys(JSON.parse(new TextDecoder().decode(bytes)) ?? {}).length > 0;
        } catch {
            return false;
        }
    }
    case 'agy':
        return agySignedIn();
    default:
        return false;
    }
}

/** `command` on the PATH or where installers and Node version managers put it, as isled looks; else null. */
// The same places isled looks in (brain.rs `install_dirs`), for an AI installed with npm, nvm, Homebrew…
function findProgram(command) {
    const home = GLib.get_home_dir();
    const env = (name, fallback) => GLib.getenv(name) || fallback;
    const dirs = [
        GLib.build_filenamev([home, '.local/bin']), GLib.build_filenamev([home, '.npm-global/bin']),
        GLib.build_filenamev([env('BUN_INSTALL', `${home}/.bun`), 'bin']),
        GLib.build_filenamev([env('VOLTA_HOME', `${home}/.volta`), 'bin']),
        env('PNPM_HOME', `${home}/.local/share/pnpm`),
        ...['.local/share/fnm/aliases/default/bin', '.fnm/aliases/default/bin', '.claude/local', '.grok/bin',
            '.opencode/bin', '.local/share/mise/shims', '.asdf/shims', '.yarn/bin', '.linuxbrew/bin', '.nix-profile/bin']
            .map(dir => GLib.build_filenamev([home, dir])),
        '/home/linuxbrew/.linuxbrew/bin', '/run/current-system/sw/bin',
    ];
    return GLib.find_program_in_path(command) ?? [...dirs, ...nvmBins(home), '/usr/local/bin']
        .map(dir => GLib.build_filenamev([dir, command]))
        .find(path => GLib.file_test(path, GLib.FileTest.IS_EXECUTABLE)) ?? null;
}

/** nvm's Nodes' bin folders, newest first. */
function nvmBins(home) {
    const xdg = GLib.build_filenamev([GLib.get_user_config_dir(), 'nvm']);
    const dir = GLib.getenv('NVM_DIR') ||
        (GLib.file_test(xdg, GLib.FileTest.IS_DIR) ? xdg : GLib.build_filenamev([home, '.nvm']));
    const root = GLib.build_filenamev([dir, 'versions', 'node']);
    const versions = [];
    try {
        const children = Gio.File.new_for_path(root).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
        for (let info = children.next_file(null); info; info = children.next_file(null))
            versions.push(info.get_name());
    } catch {
        return [];
    }
    const parts = name => name.replace(/^v/, '').split('.').map(Number);
    versions.sort((a, b) => {
        const [x, y] = [parts(a), parts(b)];
        const differ = x.findIndex((n, i) => n !== y[i]);
        return differ < 0 ? 0 : (y[differ] ?? 0) - (x[differ] ?? 0);
    });
    return versions.map(name => GLib.build_filenamev([root, name, 'bin']));
}

/** The AI providers signed in here, as rows to switch: Claude Code's sign-in, Codex's (or its logs), Grok's and
 * Antigravity's; and one turned on that is signed out now, saying so, so the user's choice never looks undone. */
// Where isled reads them (usage.rs): Claude Code's config dir, the user's Codex home and Isle's own.
function usageProviders(settings) {
    const providers = [];
    // Only a switch the user turned on themselves: Claude's, Codex's and Grok's are on by default.
    const signedOut = (key, title, app) => {
        if (settings.get_user_value(key)?.unpack() === true)
            providers.push({key, title, subtitle: `Войдите в ${app}, чтобы снова увидеть лимиты`});
    };
    // The plan's name is isled's (Settings → Assistant, the Usage page), as the apps name it.
    if (GLib.file_test(GLib.build_filenamev([claudeConfigDir(), '.credentials.json']), GLib.FileTest.EXISTS))
        providers.push({key: 'usage-claude', title: 'Claude', subtitle: 'Подключено через Claude Code'});
    else
        signedOut('usage-claude', 'Claude', 'Claude Code');
    const signedIn = GLib.file_test(GLib.build_filenamev([codexHome(), 'auth.json']), GLib.FileTest.EXISTS);
    const sessions = [[codexHome(), 'sessions'], [GLib.get_user_data_dir(), 'isle', 'codex', 'sessions']];
    if (signedIn || sessions.some(dir => GLib.file_test(GLib.build_filenamev(dir), GLib.FileTest.IS_DIR)))
        providers.push({key: 'usage-codex', title: 'ChatGPT', subtitle: 'Подключено через Codex'});
    else
        signedOut('usage-codex', 'ChatGPT', 'Codex');
    if (GLib.file_test(GLib.build_filenamev([grokHome(), 'auth.json']), GLib.FileTest.EXISTS))
        providers.push({key: 'usage-grok', title: 'Grok', subtitle: 'Подключено через Grok'});
    else
        signedOut('usage-grok', 'Grok', 'Grok');
    if (agySignedIn()) {
        providers.push({key: 'usage-agy', title: 'Antigravity',
            subtitle: 'Лимиты Gemini, Claude, GPT и Argon проверяются при открытии вкладки, максимум раз в 30 минут'});
    } else {
        signedOut('usage-agy', 'Antigravity', 'Antigravity (agy)');
    }
    return providers;
}

/** The seekbar's wave, from cava: greyed out, saying so, while cava isn't installed (looked for each time
 * Settings open). */
function seekbarWaveRow(settings) {
    const row = switchRow(settings, 'seekbar-wave', 'Анимация шкалы воспроизведения',
        'В открытом проигрывателе шкала реагирует на музыку через cava');
    if (GLib.find_program_in_path('cava') === null) {
        lockSwitch(row, true);
        row.subtitle = 'Установите пакет cava из репозитория дистрибутива, чтобы включить анимацию';
    }
    return row;
}

/** Items of a drop-down's list that wrap a long name rather than cutting it. */
function wrappingItems() {
    const factory = new Gtk.SignalListItemFactory();
    factory.connect('setup', (_factory, item) => item.set_child(new Gtk.Label({
        xalign: 0, wrap: true, wrap_mode: Pango.WrapMode.WORD_CHAR, max_width_chars: 36,
    })));
    factory.connect('bind', (_factory, item) => {
        item.get_child().label = item.get_item().get_string();
    });
    return factory;
}

/** Keep the selected value compact. The drop-down shows the full names. */
function valueItem() {
    const factory = new Gtk.SignalListItemFactory();
    factory.connect('setup', (_factory, item) => item.set_child(new Gtk.Label({
        xalign: 1, max_width_chars: 28, ellipsize: Pango.EllipsizeMode.END,
    })));
    factory.connect('bind', (_factory, item) => {
        item.get_child().label = item.get_item().get_string();
    });
    return factory;
}

/** A drop-down for a string or int key with fixed choices or labels refreshed from settings. */
function choiceRow(settings, key, title, subtitle, choices, watch = []) {
    const current = () => settings.get_value(key).unpack();
    let rows = typeof choices === 'function' ? choices() : choices;
    const model = () => Gtk.StringList.new(rows.map(([, label]) => label));
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: model(),
        factory: valueItem(),
        list_factory: wrappingItems(),
    });
    // A value not in the list (from an older Isle, say) shows as the first choice, and stays until one is picked.
    let syncing = false;
    const sync = (refresh = false) => {
        syncing = true;
        if (refresh) {
            rows = choices();
            row.model = model();
        }
        row.selected = Math.max(0, rows.findIndex(([value]) => value === current()));
        syncing = false;
    };
    sync();
    const changed = [[settings, settings.connect(`changed::${key}`, () => sync())],
        ...watch.map(([source, name]) => [source, source.connect(`changed::${name}`, () => sync(true))])];
    row.connect('notify::selected', () => {
        const value = rows[row.selected]?.[0];
        if (!syncing && value !== undefined && value !== current())
            settings.set_value(key, new GLib.Variant(settings.get_value(key).get_type_string(), value));
    });
    row.connect('destroy', () => changed.forEach(([source, id]) => source.disconnect(id)));
    return row;
}

/** Whole numbers from `min` to `max`, bound to an int key. */
function spinRow(settings, key, title, subtitle, min, max) {
    const row = Adw.SpinRow.new_with_range(min, max, 1);
    row.title = title;
    row.subtitle = subtitle;
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

/** A small × beside a shortcut that takes it off; `onClick` does. */
function removeButton(onClick) {
    const button = iconButton('window-close-symbolic', 'Удалить сочетание клавиш');
    button.connect('clicked', onClick);
    return button;
}

/** A row showing `key`'s shortcut; clicking it records a new one. */
function shortcutRow(settings, key, title, subtitle) {
    const row = new Adw.ActionRow({title, subtitle, activatable: true});
    const shown = new Gtk.ShortcutLabel({disabled_text: 'Выключено', valign: Gtk.Align.CENTER});
    const remove = removeButton(() => settings.set_strv(key, []));
    const sync = () => {
        shown.accelerator = settings.get_strv(key)[0] ?? '';
        remove.visible = Boolean(shown.accelerator);
    };
    const changed = settings.connect(`changed::${key}`, sync);
    row.connect('destroy', () => settings.disconnect(changed));
    sync();
    row.add_suffix(shown);
    row.add_suffix(remove);
    row.connect('activated', () => recordShortcut(row.get_root(), accelerator => {
        // One GNOME or Isle already uses would take it from there: kept as it was, and said why.
        const taken = accelerator && shortcutTakenBy(accelerator, settings, key);
        if (taken) {
            row.get_root()?.add_toast?.(new Adw.Toast({title: shortcutConflict(accelerator, taken)}));
            return;
        }
        settings.set_strv(key, accelerator ? [accelerator] : []);
    }));
    return row;
}

/** `accelerator` as [keyval, modifiers], the key lower case, for comparing. */
function parsedAccelerator(accelerator) {
    const [, keyval, modifiers] = Gtk.accelerator_parse(accelerator);
    return [Gdk.keyval_to_lower(keyval), modifiers];
}

function shortcutConflict(accelerator, taken) {
    return `Сочетание ${Gtk.accelerator_get_label(...parsedAccelerator(accelerator))} уже занято: ${taken}`;
}

/** GNOME's shortcut settings, and what they are for (said in the warning). */
const GNOME_SHORTCUTS = [
    ['org.gnome.desktop.wm.keybindings', 'Сочетание для управления окнами GNOME'],
    ['org.gnome.shell.keybindings', 'Сочетание GNOME Shell'],
    ['org.gnome.mutter.keybindings', 'Сочетание для управления окнами GNOME'],
    ['org.gnome.mutter.wayland.keybindings', 'Сочетание GNOME'],
    ['org.gnome.settings-daemon.plugins.media-keys', 'Системное сочетание GNOME'],
];

/** What already uses `accelerator` ("a GNOME Shell shortcut", "Isle's Calendar shortcut"), or null; `ownKey` is the
 * key being set, which may keep its own. */
function shortcutTakenBy(accelerator, settings, ownKey) {
    const [keyval, modifiers] = parsedAccelerator(accelerator);
    const same = list => list.some(other => {
        const [otherKey, otherModifiers] = parsedAccelerator(other);
        return otherKey === keyval && otherModifiers === modifiers;
    });
    const source = Gio.SettingsSchemaSource.get_default();
    for (const [id, what] of GNOME_SHORTCUTS) {
        const schema = source.lookup(id, true);
        if (!schema)
            continue;
        const gnome = new Gio.Settings({settings_schema: schema});
        const used = schema.list_keys().some(name =>
            schema.get_key(name).get_value_type().dup_string() === 'as' && same(gnome.get_strv(name)));
        if (used)
            return what;
    }
    // The user's own shortcuts (Settings → Keyboard → Custom Shortcuts), each at a path of its own.
    const media = source.lookup('org.gnome.settings-daemon.plugins.media-keys', true);
    const custom = source.lookup('org.gnome.settings-daemon.plugins.media-keys.custom-keybinding', true);
    if (media && custom) {
        for (const path of new Gio.Settings({settings_schema: media}).get_strv('custom-keybindings')) {
            const own = new Gio.Settings({settings_schema: custom, path});
            const binding = own.get_string('binding');
            if (binding && same([binding]))
                return `ваше сочетание «${own.get_string('name')}»`;
        }
    }
    const isle = [['voice-shortcut', 'Ассистент'], ...SHORTCUT_PAGES.map(([name, title]) => [`shortcut-${name}`, title])];
    for (const [other, title] of isle) {
        if (other !== ownKey && same(settings.get_strv(other)))
            return `сочетание «${title}» в Isle8`;
    }
    return null;
}

/** Waits for a key combination with a modifier, then hands it to `done`; Esc cancels, Backspace clears it. With
 * `superV`, Super+V too: GNOME takes it before any window sees it, so Isle hands it over (shortcutRecorder.js). */
function recordShortcut(window, done, {superV = false} = {}) {
    // A small sheet, as tall as what it says (no scrolling): the keyboard on a tile, what to do, and the two keys
    // that do something else.
    const dialog = new Adw.Dialog({title: 'Сочетание клавиш', content_width: 400, css_classes: [PREFERENCES_STYLE]});
    const remove = () => {
        done('');
        dialog.close();
    };
    const clear = new Gtk.Button({label: 'Удалить сочетание', halign: Gtk.Align.CENTER});
    clear.connect('clicked', remove);
    const page = new Adw.StatusPage({
        icon_name: 'input-keyboard-symbolic',
        title: 'Нажмите новое сочетание клавиш',
        description: 'Используйте Super, Ctrl или Alt. Esc закрывает окно, Backspace удаляет сочетание.',
        child: clear,
    });
    const view = new Adw.ToolbarView({content: page});
    view.add_top_bar(new Adw.HeaderBar());
    dialog.set_child(view);
    const presses = new Gtk.EventControllerKey({propagation_phase: Gtk.PropagationPhase.CAPTURE});
    presses.connect('key-pressed', (_presses, keyval, keycode, state) => {
        const modifiers = state & Gtk.accelerator_get_default_mod_mask();
        if (!modifiers && keyval === Gdk.KEY_Escape) {
            dialog.close();
        } else if (!modifiers && keyval === Gdk.KEY_BackSpace) {
            remove();
        } else if (modifiers & (Gdk.ModifierType.SUPER_MASK | Gdk.ModifierType.CONTROL_MASK | Gdk.ModifierType.ALT_MASK) &&
            Gtk.accelerator_valid(keyval, modifiers)) {
            // Shift alone would take a capital letter from every app.
            done(Gtk.accelerator_name_with_keycode(null, keyval, keycode, modifiers));
            dialog.close();
        } else {
            return Gdk.EVENT_PROPAGATE;
        }
        return Gdk.EVENT_STOP;
    });
    dialog.add_controller(presses);
    if (superV) {
        const stop = listenForSuperV(() => {
            done('<Super>v');
            dialog.close();
        });
        dialog.connect('closed', stop);
    }
    dialog.present(window);
}

/** Asks, then clears everything but pinned items from the clipboard history. */
function confirmClear(window) {
    confirm(window, {
        heading: 'Очистить историю буфера обмена?',
        body: 'Все записи, кроме закреплённых, будут удалены.',
        action: 'Очистить',
    }, () => Gio.DBus.session.call(DAEMON, DAEMON_PATH, CLIPBOARD_INTERFACE, 'Очистить', null, null,
        Gio.DBusCallFlags.NONE, -1, null, null));
}

/** Asks `heading` (with `body`) and runs `onYes` if the user picks `action`, a destructive one. */
function confirm(window, {heading, body, action}, onYes) {
    // AlertDialog since libadwaita 1.5 (GNOME 46); MessageDialog is its deprecated forerunner.
    const dialog = Adw.AlertDialog ? new Adw.AlertDialog({heading, body, css_classes: [PREFERENCES_STYLE]})
        : new Adw.MessageDialog({transient_for: window, heading, body, css_classes: [PREFERENCES_STYLE]});
    dialog.add_response('cancel', 'Отмена');
    dialog.add_response('yes', action);
    dialog.set_close_response('cancel');
    dialog.set_default_response('cancel');
    dialog.set_response_appearance('yes', Adw.ResponseAppearance.DESTRUCTIVE);
    dialog.connect('response', (_dialog, response) => {
        if (response === 'yes')
            onYes();
    });
    if (Adw.AlertDialog)
        dialog.present(window);
    else
        dialog.present();
}

/** Where updating is explained, and the command that updates a one-line install. */
const UPDATE_HELP = 'https://github.com/pluseight8/isle8/blob/main/docs/install.md#updating';
const INSTALL_COMMAND = 'curl -fsSL https://raw.githubusercontent.com/pluseight8/isle8/main/get.sh | bash';
/** Isle's releases; one's own page is `${RELEASES}/tag/v<version>` (the latest may be another system's alone). */
const RELEASES = 'https://github.com/pluseight8/isle8/releases';
/** Installs version `$1` with that release's own get.sh (no sudo), appending to the log `$2`: first who runs
 * it ("isle-update-pid <pid> <boot id>"), last "isle-update-done <exit status>". */
const UPDATE_SCRIPT = 'exec >>"$2" 2>&1 </dev/null; ' +
    'echo "isle-update-pid $$ $(cat /proc/sys/kernel/random/boot_id 2>/dev/null)"; set -o pipefail; ' +
    'curl -fsSL --retry 2 "https://raw.githubusercontent.com/pluseight8/isle8/v$1/get.sh" | ISLE_VERSION="$1" bash; ' +
    'echo "isle-update-done $?"';
/** The update's log; its first line names the version ("isle-update 1.5.0"). */
const UPDATE_LOG = GLib.build_filenamev([GLib.get_user_cache_dir(), 'isle', 'update.log']);
/** Longest a started update may take to say who runs it before it counts as never started. */
const UPDATE_START_US = 60 * 1000000;
/** What the installer's output may say about its session; the rest of Settings' own environment is not passed. */
const UPDATE_ENV = ['PATH', 'HOME', 'LANG', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_DATA_DIRS',
    'XDG_SESSION_TYPE', 'XDG_CURRENT_DESKTOP'];

/** Whether version `a` ("1.3.0") is newer than `b`, as isle-core's release.rs orders them: number by number, and a
 * test version below its own release ("1.9.0-beta.1" before "1.9.0"). */
function isNewer(a, b) {
    if (!a)
        return false;
    const split = v => {
        const [core, ...test] = v.split('+')[0].split('-');
        return [core.split('.').map(part => parseInt(part, 10) || 0), test.length ? test.join('-').split('.') : null];
    };
    const [[x, xTest], [y, yTest]] = [split(a), split(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] ?? 0) !== (y[i] ?? 0))
            return (x[i] ?? 0) > (y[i] ?? 0);
    }
    if (!xTest || !yTest)
        return !xTest && Boolean(yTest);
    for (let i = 0; i < Math.min(xTest.length, yTest.length); i++) {
        const [p, q] = [xTest[i], yTest[i]];
        if (p === q)
            continue;
        const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
        if (pn && qn)
            return Number(p) > Number(q);
        if (pn !== qn)
            return qn;
        return p > q;
    }
    return xTest.length > yTest.length;
}

/** "today", "yesterday" or the date, for when isled last asked GitHub. */
function checkedWhen(ms) {
    const date = new Date(ms);
    const now = new Date();
    const day = value => Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
    const days = (day(now) - day(date)) / 86400000;
    return days <= 0 ? 'сегодня' : days === 1 ? 'вчера'
        : new Intl.DateTimeFormat('ru-RU', {day: 'numeric', month: 'long'}).format(date);
}

/** The version in `dir`'s metadata.json, and when it was put there (µs): after an update, the new one,
 * while the old still runs. */
function versionIn(dir) {
    try {
        const file = Gio.File.new_for_path(GLib.build_filenamev([dir, 'metadata.json']));
        const version = JSON.parse(new TextDecoder().decode(file.load_contents(null)[1]))['version-name'] ?? '';
        const at = file.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null).get_modification_date_time().to_unix_usec();
        return {version, at};
    } catch {
        return {version: '', at: 0};
    }
}

/** Why the installer stopped, in plain words: from its own "Isle: …" line or a program's error, a known
 * reason; anything else is said as a try again (the details stay in the installer's log). */
function updateFailure(output) {
    const escapes = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
    // Not Isle's markers, nor the steps ("==> Downloading").
    const lines = output.split('\n').map(line => line.replace(escapes, '').trim())
        .filter(line => line && !/^isle-update(-pid|-done)? /.test(line) && !line.startsWith('==>'));
    const all = lines.join('\n');
    const reasons = [
        // curl: no such host, refused, timed out, TLS or the connection dropped.
        [/не удалось подключиться к GitHub|^curl: \((6|7|28|35|56)\)/m, 'Проверьте подключение к интернету — GitHub недоступен'],
        [/предел запросов GitHub/, 'GitHub ограничил запросы. Повторите попытку через час'],
        [/GitHub вернул код|^curl: \(22\)/m, 'На GitHub возникла ошибка. Повторите попытку позже'],
        [/выпуск .*не найден/, 'Эта версия ещё недоступна на GitHub. Повторите попытку позже'],
        [/контрольная сумма|неожиданная структура архива|не удалось загрузить пакет/, 'Загрузка была неполной. Повторите попытку'],
        [/поддерживает GNOME Shell/, 'Эта версия Isle8 не поддерживает установленную версию GNOME'],
        [/No space left on device|Disk quota exceeded/, 'Освободите место на диске и повторите попытку'],
        [/Permission denied|Read-only file system/, 'Не удалось записать файлы Isle8. Повторите попытку'],
        [/сначала установите ([^.\s]+)/, null],
        // Failures another try won't fix as it is: no build for this kind of computer, or one install at a time.
        [/нет готового пакета Isle8/, 'Готовой сборки для этого компьютера нет. Соберите расширение из исходников'],
        [/установка Isle8 уже запущена|уже идёт установка Isle8/, 'Дождитесь завершения текущей установки Isle8 и повторите попытку'],
        // Settings' own line when the installer couldn't be started at all.
        [/the update didn.t start/, 'Не удалось запустить обновление. Повторите попытку'],
    ];
    for (const [pattern, words] of reasons) {
        const found = pattern.exec(all);
        if (found)
            return words ?? `Установите ${found[1]} и повторите попытку`;
    }
    return lines.length ? 'Обновление не завершилось. Повторите попытку' : 'Установщик остановился';
}

/** The last update per its log, {version, text, done: exit status or null, running}, or null. Running: its
 * installer is alive in this boot, or it just started and hasn't named its pid yet. */
function readUpdateLog() {
    try {
        const file = Gio.File.new_for_path(UPDATE_LOG);
        const text = new TextDecoder().decode(file.load_contents(null)[1]);
        const version = /^isle-update (\S+)/.exec(text)?.[1];
        if (!version)
            return null;
        const done = /^isle-update-done (\d+)$/m.exec(text);
        const [, pid, boot] = /^isle-update-pid (\d+) ?(\S*)$/m.exec(text) ?? [];
        const at = file.query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null).get_modification_date_time().to_unix_usec();
        let running = false;
        if (!done && pid) {
            const [, thisBoot] = GLib.file_get_contents('/proc/sys/kernel/random/boot_id');
            const cmdline = `/proc/${pid}/cmdline`;
            running = boot === new TextDecoder().decode(thisBoot).trim() && GLib.file_test(cmdline, GLib.FileTest.EXISTS) &&
                new TextDecoder().decode(GLib.file_get_contents(cmdline)[1]).includes('isle-installer');
        } else if (!done) {
            running = GLib.get_real_time() - at < UPDATE_START_US;
        }
        return {version, text, done: done ? Number(done[1]) : null, running, at};
    } catch {
        return null;
    }
}

/** Runs the installer for `version` on its own, as a unit of the user's systemd (else a process of its own),
 * so closing Settings doesn't stop it half way; its output goes to UPDATE_LOG. */
function startUpdate(version) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(UPDATE_LOG), 0o700);
    GLib.file_set_contents(UPDATE_LOG, `isle-update ${version}\n`);
    const script = ['bash', '-c', UPDATE_SCRIPT, 'isle-installer', version, UPDATE_LOG];
    const run = argv => Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
    if (GLib.find_program_in_path('systemd-run')) {
        const env = UPDATE_ENV.filter(name => GLib.getenv(name)).map(name => `--setenv=${name}=${GLib.getenv(name)}`);
        // systemd reads "$$" in a command as a "$": written twice, the shell gets its own pid.
        const escaped = script.map(arg => arg.split('$$').join('$$$$'));
        const unit = run(['systemd-run', '--user', '--collect', '--quiet', `--unit=isle-update-${GLib.get_real_time()}`,
            ...env, ...escaped]);
        // No user systemd (some containers, other inits): run it directly.
        unit.wait_check_async(null, (proc, result) => {
            try {
                proc.wait_check_finish(result);
            } catch {
                run(script);
            }
        });
    } else {
        run(script);
    }
}

/** Logs out as GNOME's own menu does, asking first; GNOME Shell loads the new Isle at the next login. */
function logOut() {
    Gio.DBus.session.call('org.gnome.SessionManager', '/org/gnome/SessionManager', 'org.gnome.SessionManager',
        'Logout', new GLib.Variant('(u)', [0]), null, Gio.DBusCallFlags.NONE, -1, null, (bus, result) => {
            try {
                bus.call_finish(result);
            } catch {
                GLib.spawn_async(null, ['gnome-session-quit', '--logout'], null, GLib.SpawnFlags.SEARCH_PATH, null);
            }
        });
}

/** The About page's update status and the switch to ask GitHub, following what isled last found (its
 * updates.json). A one-line install updates in a click; a package says how its kind updates. */
function updateRows(settings, window, version, dir) {
    const packaged = dir.startsWith('/usr/');
    // Its words come from the installer's output and GitHub too: shown as they are, never as markup.
    const status = new Adw.ActionRow({use_markup: false});
    const icon = new Gtk.Image({valign: Gtk.Align.CENTER});
    const spinner = new Gtk.Spinner({valign: Gtk.Align.CENTER, spinning: true, visible: false});
    status.add_prefix(icon);
    status.add_prefix(spinner);
    const button = (label, css) => new Gtk.Button({label, valign: Gtk.Align.CENTER, css_classes: css, visible: false});
    const how = button('Как обновить', ['flat']);
    how.connect('clicked', () => new Gtk.UriLauncher({uri: UPDATE_HELP}).launch(window, null, null));
    const copy = button('Скопировать команду', []);
    copy.tooltip_text = INSTALL_COMMAND;
    copy.connect('clicked', () => {
        window.get_display().get_clipboard().set(INSTALL_COMMAND);
        window.add_toast(new Adw.Toast({title: 'Команда скопирована'}));
    });
    const download = button('Скачать', []);
    // The new version's own release, where its .deb and .rpm are.
    download.connect('clicked', () => {
        const latest = readChecked()?.latest;
        new Gtk.UriLauncher({uri: latest ? `${RELEASES}/tag/v${latest}` : RELEASES}).launch(window, null, null);
    });
    const update = button('Обновить', ['suggested-action']);
    const logOutButton = button('Выйти из сеанса', ['suggested-action']);
    logOutButton.connect('clicked', () => logOut());
    for (const suffix of [how, copy, download, update, logOutButton])
        status.add_suffix(suffix);
    const check = switchRow(settings, 'check-updates', 'Проверять обновления', 'Проверять выпуски на GitHub раз в день');

    const file = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'isle', 'updates.json']));
    let updating = false;
    /** The timer looking at a running update again (see `sync`). */
    let watching = 0;
    const show = (iconName, css, title, subtitle, buttons = []) => {
        icon.icon_name = iconName;
        icon.css_classes = css;
        icon.visible = !updating;
        spinner.visible = updating;
        status.title = title;
        status.subtitle = subtitle;
        for (const suffix of [how, copy, download, update, logOutButton])
            suffix.visible = buttons.includes(suffix);
    };
    const readChecked = () => {
        try {
            const checked = JSON.parse(new TextDecoder().decode(file.load_contents(null)[1]));
            return checked.by === version ? checked : null;
        } catch {
            return null;
        }
    };
    const sync = () => {
        const checked = readChecked();
        const on = settings.get_boolean('check-updates');
        const {version: installed, at: installedAt} = versionIn(dir);
        const newer = on && Boolean(checked?.latest) && isNewer(checked.latest, version);
        // The last update, also one started before Settings was closed and opened again.
        const last = readUpdateLog();
        updating = Boolean(last?.running);
        // Failed or cut off (a logout or restart ended it). Not when its version is in place (the extension
        // goes in whole, after the programs: what stopped came after) or any install came since (a terminal).
        const failed = last && !last.running && last.done !== 0 && !packaged && last.version === checked?.latest &&
            installed !== last.version && !(installedAt > last.at);
        // While it runs, looked at again now and then: an installer ended by a logout says nothing more.
        if (updating && !watching) {
            watching = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 3, () => {
                sync();
                if (updating)
                    return GLib.SOURCE_CONTINUE;
                watching = 0;
                return GLib.SOURCE_REMOVE;
            });
        }
        if (updating) {
            show(null, [], `Обновление до Isle8 ${last.version}…`, 'Идёт загрузка и установка. Параметры можно закрыть');
        } else if (failed) {
            // Before "installed": one that stopped half way may have put part of it in place.
            update.label = 'Повторить попытку';
            const why = (last.done === null ? 'Обновление прервалось' : updateFailure(last.text)).replace(/\.+$/, '');
            show('dialog-warning-symbolic', ['warning'], 'Не удалось установить обновление',
                `${why[0].toUpperCase()}${why.slice(1)}. Можно также выполнить команду в терминале`, [copy, update]);
        } else if (installed && isNewer(installed, version)) {
            // Installed, here or from a terminal: the shell runs the old one until the next login.
            show('object-select-symbolic', ['success'], `Установлена версия Isle8 ${installed}`,
                'Выйдите из сеанса и войдите снова для завершения', [logOutButton]);
        } else if (!on) {
            show('software-update-available-symbolic', ['dim-label'], 'Проверка обновлений выключена',
                'Включите проверку, чтобы узнавать о новых версиях');
        } else if (newer && packaged) {
            const arch = GLib.file_test('/etc/arch-release', GLib.FileTest.EXISTS);
            show('software-update-available-symbolic', ['accent'], `Доступна версия Isle8 ${checked.latest}`, arch
                ? 'Обновите пакет из AUR, затем заново войдите в сеанс'
                : `Скачайте и установите .${GLib.file_test('/etc/debian_version', GLib.FileTest.EXISTS) ? 'deb' : 'rpm'}, затем заново войдите в сеанс`,
            arch ? [how] : [how, download]);
        } else if (newer) {
            update.label = 'Обновить';
            show('software-update-available-symbolic', ['accent'], `Доступна версия Isle8 ${checked.latest}`,
                'Задачи, события и настройки сохранятся', [update]);
        } else if (checked?.at_ms && checked.latest) {
            // Only once GitHub answered: a look that failed stamps the time too, with no version.
            show('object-select-symbolic', ['success'], 'Установлена последняя версия', `Проверено ${checkedWhen(checked.at_ms)}`);
        } else {
            show('software-update-available-symbolic', ['dim-label'], 'Обновления ещё не проверялись', 'Isle8 проверяет выпуски на GitHub раз в день');
        }
    };
    update.connect('clicked', () => {
        const latest = readChecked()?.latest;
        // Never two at once: one may still run from before Settings was opened again.
        if (!latest || updating || readUpdateLog()?.running)
            return;
        try {
            startUpdate(latest);
        } catch (e) {
            console.warn(`Isle: could not start the update: ${e.message}`);
            GLib.file_set_contents(UPDATE_LOG, `isle-update ${latest}\nIsle: the update didn’t start\nisle-update-done 1\n`);
        }
        sync();
    });
    // isled writes updates.json after each look (switched on, or once a day), the installer its log as it
    // goes: the row follows while open.
    const monitors = [file, Gio.File.new_for_path(UPDATE_LOG)].map(watched => {
        const monitor = watched.monitor_file(Gio.FileMonitorFlags.NONE, null);
        monitor.connect('changed', () => sync());
        return monitor;
    });
    const changed = settings.connect('changed::check-updates', () => sync());
    window.connect('close-request', () => {
        monitors.forEach(monitor => monitor.cancel());
        settings.disconnect(changed);
        if (watching)
            GLib.Source.remove(watching);
        watching = 0;
        return false;
    });
    sync();
    return [status, check];
}

/** Runs `isled --report` and puts what it says on the clipboard, saying so on `row`. */
function copyReport(window, row) {
    const isled = findProgram('isled');
    if (!isled) {
        row.subtitle = 'Переустановите Isle8 и повторите попытку';
        return;
    }
    const process = Gio.Subprocess.new([isled, '--report'], Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
    process.communicate_utf8_async(null, null, (_process, result) => {
        try {
            const [, output] = process.communicate_utf8_finish(result);
            window.get_display().get_clipboard().set(output);
            window.add_toast(new Adw.Toast({title: 'Диагностический отчёт скопирован'}));
        } catch (e) {
            console.warn(`Isle: could not make the report: ${e.message}`);
            row.subtitle = 'Не удалось собрать диагностику. Повторите попытку';
        }
    });
}

/** Lists the ignored apps, each with a remove button, and a search to add one. */
function fillIgnoredApps(group, settings) {
    const key = 'clipboard-ignored-apps';
    const apps = Gio.AppInfo.get_all()
        .filter(app => app.should_show() && app.get_id())
        .sort((a, b) => a.get_display_name().localeCompare(b.get_display_name()));
    let rows = [];

    const add = new Adw.ComboRow({
        title: 'Добавить приложение',
        model: Gtk.StringList.new(['Выбрать…', ...apps.map(app => app.get_display_name())]),
        factory: valueItem(),
        list_factory: wrappingItems(),
        // Search needs to know what text to match.
        expression: new Gtk.PropertyExpression(Gtk.StringObject, null, 'string'),
        enable_search: true,
    });
    add.connect('notify::selected', () => {
        const app = apps[add.selected - 1];
        if (!app)
            return;
        const ids = settings.get_strv(key);
        if (!ids.includes(app.get_id()))
            settings.set_strv(key, [...ids, app.get_id()]);
        add.selected = 0;
    });

    const refresh = () => {
        rows.forEach(row => group.remove(row));
        // Only apps on this computer; the built-in list names others too.
        rows = settings.get_strv(key).map(id => [id, DesktopAppInfo.new(id)]).filter(([, app]) => app).map(([id, app]) => {
            const row = new Adw.ActionRow({title: app.get_display_name(), use_markup: false});
            if (app.get_icon())
                row.add_prefix(new Gtk.Image({gicon: app.get_icon(), pixel_size: 24}));
            const remove = iconButton('list-remove-symbolic', `Убрать «${app.get_display_name()}» из исключений`);
            remove.connect('clicked', () => settings.set_strv(key, settings.get_strv(key).filter(other => other !== id)));
            row.add_suffix(remove);
            return row;
        });
        // Keep "Add an app" last.
        group.remove(add);
        rows.forEach(row => group.add(row));
        group.add(add);
    };
    group.add(add);
    const changed = settings.connect(`changed::${key}`, refresh);
    group.connect('destroy', () => settings.disconnect(changed));
    refresh();
}
