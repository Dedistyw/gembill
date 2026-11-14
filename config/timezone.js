const { getSetting } = require('./settingsManager');

const DEFAULT_TIMEZONE = 'Asia/Jakarta';

// Daftar timezone yang kita tampilkan di UI.
// Semua menggunakan nama IANA, bukan offset +07:00.
const TIMEZONE_OPTIONS = [
    { value: 'Asia/Jakarta', label: 'WIB — Asia/Jakarta (UTC+7)' },
    { value: 'Asia/Makassar', label: 'WITA — Asia/Makassar (UTC+8)' },
    { value: 'Asia/Jayapura', label: 'WIT — Asia/Jayapura (UTC+9)' },
    { value: 'Asia/Singapore', label: 'Asia/Singapore (UTC+8)' },
    { value: 'Asia/Kuala_Lumpur', label: 'Asia/Kuala Lumpur (UTC+8)' },
    { value: 'Asia/Bangkok', label: 'Asia/Bangkok (UTC+7)' },
    { value: 'Asia/Manila', label: 'Asia/Manila (UTC+8)' },
    { value: 'Asia/Tokyo', label: 'Asia/Tokyo (UTC+9)' },
    { value: 'Asia/Seoul', label: 'Asia/Seoul (UTC+9)' },
    { value: 'Australia/Perth', label: 'Australia/Perth (UTC+8)' },
    { value: 'Australia/Darwin', label: 'Australia/Darwin (UTC+9:30)' },
    { value: 'Australia/Sydney', label: 'Australia/Sydney (UTC+10/+11 DST)' },
    { value: 'Europe/London', label: 'Europe/London (UTC+0/+1 DST)' },
    { value: 'Europe/Berlin', label: 'Europe/Berlin (UTC+1/+2 DST)' },
    { value: 'America/New_York', label: 'America/New York (UTC-5/-4 DST)' },
    { value: 'America/Los_Angeles', label: 'America/Los Angeles (UTC-8/-7 DST)' },
    { value: 'UTC', label: 'UTC (UTC+0)' }
];

/**
 * Mengambil timezone aplikasi dari settings.json.
 * Database SQLite tetap menggunakan UTC.
 */
function getTimezone() {
    const configured = getSetting('timezone', DEFAULT_TIMEZONE);

    if (isValidTimezone(configured)) {
        return configured;
    }

    return DEFAULT_TIMEZONE;
}

/**
 * Validasi timezone menggunakan database timezone bawaan Node/ICU.
 */
function isValidTimezone(timeZone) {
    if (typeof timeZone !== 'string' || !timeZone.trim()) {
        return false;
    }

    try {
        new Intl.DateTimeFormat('en-US', {
            timeZone,
            timeZoneName: 'short'
        }).format(new Date());

        return true;
    } catch (error) {
        return false;
    }
}

/**
 * Format tanggal berdasarkan timezone aplikasi.
 */
function formatDateTime(date = new Date(), locale = 'id-ID', options = {}) {
    const defaultOptions = {
        timeZone: getTimezone(),
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    };

    return new Intl.DateTimeFormat(locale, {
        ...defaultOptions,
        ...options,
        timeZone: options.timeZone || getTimezone()
    }).format(new Date(date));
}

/**
 * Mengambil tanggal lokal aplikasi dalam format YYYY-MM-DD.
 */
function getLocalDateString(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: getTimezone(),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date(date));

    const values = {};
    for (const part of parts) {
        if (part.type !== 'literal') {
            values[part.type] = part.value;
        }
    }

    return `${values.year}-${values.month}-${values.day}`;
}

/**
 * Mengambil tahun dan bulan lokal aplikasi.
 */
function getLocalYearMonth(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: getTimezone(),
        year: 'numeric',
        month: '2-digit'
    }).formatToParts(new Date(date));

    const values = {};
    for (const part of parts) {
        if (part.type !== 'literal') {
            values[part.type] = part.value;
        }
    }

    return {
        year: Number(values.year),
        month: Number(values.month)
    };
}

/**
 * Mengubah waktu lokal aplikasi menjadi Date UTC.
 *
 * Contoh:
 *   Asia/Jakarta 2026-10-08 00:00:00
 *   -> 2026-10-07 17:00:00 UTC
 *
 * Input harus berupa komponen tanggal/waktu lokal,
 * bukan string yang langsung diparse oleh new Date().
 */
function localDateTimeToUTC(
    year,
    month,
    day,
    hour = 0,
    minute = 0,
    second = 0
) {
    const values = [
        Number(year),
        Number(month),
        Number(day),
        Number(hour),
        Number(minute),
        Number(second)
    ];

    if (values.some(value => !Number.isInteger(value))) {
        throw new TypeError('Komponen tanggal/waktu harus berupa angka bulat');
    }

    // Tebakan awal menggunakan UTC, kemudian hitung offset timezone
    // pada waktu tersebut dan koreksi sampai mendapatkan instant UTC
    // yang benar untuk waktu lokal yang diminta.
    let utcMillis = Date.UTC(
        values[0],
        values[1] - 1,
        values[2],
        values[3],
        values[4],
        values[5]
    );

    const timeZone = getTimezone();

    for (let i = 0; i < 3; i++) {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        }).formatToParts(new Date(utcMillis));

        const local = {};

        for (const part of parts) {
            if (part.type !== 'literal') {
                local[part.type] = Number(part.value);
            }
        }

        // Beberapa ICU/locale dapat merepresentasikan midnight sebagai 24.
        // Normalisasi ke 00 agar perhitungan tetap konsisten.
        if (local.hour === 24) {
            local.hour = 0;
        }

        const localAsUTC = Date.UTC(
            local.year,
            local.month - 1,
            local.day,
            local.hour,
            local.minute,
            local.second
        );

        const desiredAsUTC = Date.UTC(
            values[0],
            values[1] - 1,
            values[2],
            values[3],
            values[4],
            values[5]
        );

        const offset = localAsUTC - utcMillis;
        utcMillis = desiredAsUTC - offset;
    }

    return new Date(utcMillis);
}

/**
 * Menghasilkan timestamp UTC dalam format SQLite:
 * YYYY-MM-DD HH:mm:ss
 *
 * SQLite tetap menyimpan UTC.
 */
function localDateTimeToSQLiteUTC(
    year,
    month,
    day,
    hour = 0,
    minute = 0,
    second = 0
) {
    const utcDate = localDateTimeToUTC(
        year,
        month,
        day,
        hour,
        minute,
        second
    );

    return utcDate.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Mendapatkan awal hari lokal aplikasi dalam format UTC SQLite.
 */
function getStartOfLocalDayUTC(date = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: getTimezone(),
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(new Date(date));

    const values = {};

    for (const part of parts) {
        if (part.type !== 'literal') {
            values[part.type] = Number(part.value);
        }
    }

    return localDateTimeToSQLiteUTC(
        values.year,
        values.month,
        values.day,
        0,
        0,
        0
    );
}

/**
 * Mendapatkan awal bulan lokal aplikasi dalam format UTC SQLite.
 */
function getStartOfLocalMonthUTC(year, month) {
    return localDateTimeToSQLiteUTC(
        Number(year),
        Number(month),
        1,
        0,
        0,
        0
    );
}

/**
 * Mendapatkan awal bulan berikutnya dalam timezone aplikasi,
 * dalam format UTC SQLite.
 */
function getStartOfNextLocalMonthUTC(year, month) {
    const date = new Date(Date.UTC(
        Number(year),
        Number(month),
        1,
        0,
        0,
        0
    ));

    return localDateTimeToSQLiteUTC(
        date.getUTCFullYear(),
        date.getUTCMonth() + 1,
        1,
        0,
        0,
        0
    );
}

/**
 * Daftar timezone untuk UI admin.
 */
function getTimezoneOptions() {
    return TIMEZONE_OPTIONS;
}

module.exports = {
    DEFAULT_TIMEZONE,
    TIMEZONE_OPTIONS,
    getTimezone,
    isValidTimezone,
    formatDateTime,
    getLocalDateString,
    getLocalYearMonth,
    localDateTimeToUTC,
    localDateTimeToSQLiteUTC,
    getStartOfLocalDayUTC,
    getStartOfLocalMonthUTC,
    getStartOfNextLocalMonthUTC,
    getTimezoneOptions
};
