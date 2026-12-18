// Shared by the booking form and the Edge Function. All monetary values are USD cents.
export const catalog = {
  "Computers & Laptops": {
    "New Windows Computer Setup": 12750,
    "New Apple Mac Setup": 12750,
    "Slow Computer Troubleshooting & Cleanup": 8500,
    "Computer Won't Turn On or Start": 8500,
    "Computer Freezing or Crashing": 8500,
    "Windows Installation or Reinstallation": 12750,
    "macOS Installation or Reinstallation": 12750,
    "Operating System Updates & Upgrades": 7650,
    "Software Installation & Configuration": 6800,
    "RAM or SSD Upgrade (Labor Only)": 8500,
    "Monitor & Computer Accessory Setup": 6800,
    "Home Office Computer Setup": 14875
  },
  "Wi-Fi & Home Internet": {
    "New Wi-Fi Router Setup": 12750,
    "New Modem Setup & Activation Assistance": 10625,
    "Slow Internet Troubleshooting": 10625,
    "Internet Connection Troubleshooting": 10625,
    "Wi-Fi Dead Zone Troubleshooting": 10625,
    "Wi-Fi Extender Installation & Setup": 8500,
    "Mesh Wi-Fi System Setup (Up to 3 Units)": 14875,
    "Wi-Fi Password Change & Security Setup": 6800,
    "Guest Wi-Fi Network Setup": 6800,
    "Connect Devices to Home Wi-Fi (Up to 5)": 7650,
    "Home Network Performance Assessment": 12750
  },
  "Printers & Scanners": {
    "New Printer Installation & Setup": 8500,
    "Wireless Printer Connection": 7650,
    "Printer Offline Troubleshooting": 7650,
    "Printer Error & Printing Troubleshooting": 8500,
    "Scanner Setup & Configuration": 7650,
    "Mobile Phone Printing Setup": 6800,
    "Printer Software & Driver Installation": 6800
  },
  "Smartphones & Tablets": {
    "New iPhone Setup": 8500,
    "New Android Phone Setup": 8500,
    "New iPad or Tablet Setup": 8500,
    "Old Phone to New Phone Data Transfer": 10625,
    "Smartphone or Tablet Troubleshooting": 7650,
    "Mobile App Installation & Setup": 6800,
    "iCloud or Google Account Setup": 6800,
    "Phone Storage Cleanup & Optimization": 7650,
    "Bluetooth Device & Accessory Pairing": 6800,
    "Smartwatch Setup & Pairing": 7650,
    "Parental Controls & Screen Time Setup": 8500
  },
  "TVs, Streaming & Entertainment": {
    "New Smart TV Setup & Configuration": 10200,
    "Smart TV Troubleshooting": 8500,
    "Roku Setup & Configuration": 7650,
    "Amazon Fire TV Stick Setup": 7650,
    "Apple TV Setup & Configuration": 7650,
    "Streaming App Setup (Up to 5 Apps)": 6800,
    "Cable Box Connection & Setup": 8500,
    "Universal Remote Programming": 7650,
    "Soundbar Setup & Connection": 8500,
    "Home Theater Connection & Configuration": 12750,
    "Streaming & Buffering Troubleshooting": 8500,
    "Cable TV to Streaming Transition Assistance": 10625
  },
  "Smart Home Devices": {
    "Amazon Alexa & Echo Setup": 7650,
    "Google Home & Nest Speaker Setup": 7650,
    "Apple HomePod Setup": 7650,
    "Smart Light Bulb & Plug Setup (Up to 4)": 8500,
    "Smart Home Hub Setup": 8500,
    "Wireless Video Doorbell Setup": 10625,
    "Wireless Security Camera Setup (Per Camera)": 11050,
    "Existing Security Camera Troubleshooting": 8500,
    "Smart Thermostat App Configuration": 8500,
    "Smart Lock App Configuration": 8500,
    "Smart Home Automation & Routine Setup": 10625,
    "Smart Home Device Connection Troubleshooting": 8500
  },
  "Internet Security & Online Accounts": {
    "Virus & Malware Removal": 12750,
    "Antivirus Installation & Configuration": 7650,
    "Email Account Setup": 6800,
    "Email Troubleshooting": 7650,
    "Password Reset & Account Recovery Assistance": 7650,
    "Password Manager Setup": 7650,
    "Two-Factor Authentication Setup": 6800,
    "Suspicious Email & Scam Assessment": 7650,
    "Online Account Security Review": 10625,
    "Compromised Device & Account Assistance": 12750
  },
  "Data, Photos & Backups": {
    "Old Computer to New Computer Data Transfer": 12750,
    "Computer Data Backup": 10625,
    "External Hard Drive Backup Setup": 8500,
    "Cloud Backup Setup": 8500,
    "iCloud Photo Backup & Synchronization": 8500,
    "Google Photos Setup & Synchronization": 8500,
    "Digital File & Photo Organization (1 Hour)": 8500,
    "Deleted File Recovery Assessment": 10625
  },
  "Gaming & Entertainment Devices": {
    "PlayStation Setup & Configuration": 10625,
    "Xbox Setup & Configuration": 10625,
    "Nintendo Switch Setup & Configuration": 8500,
    "Gaming PC Setup": 12750,
    "Gaming Network Connection Troubleshooting": 10625,
    "Gaming Account & Parental Control Setup": 7650,
    "VR Headset Setup & Configuration": 10625
  }
};

const eastern = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

function localParts(timestamp) {
  return Object.fromEntries(eastern.formatToParts(timestamp).map(({type, value}) => [type, value]));
}

export function today(timestamp = Date.now()) {
  const {year, month, day} = localParts(timestamp);
  return year + "-" + month + "-" + day;
}

// Round-trip Eastern wall time through the zone, independent of the visitor's offset.
export function startTime(date, time) {
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !/^\d\d:\d\d$/.test(time)) return NaN;
  const target = Date.parse(date + "T" + time + ":00Z");
  if (!Number.isFinite(target)) return NaN;
  for (const offset of [4, 5]) {
    const instant = target + offset * 3600000;
    const {year, month, day, hour, minute} = localParts(instant);
    if ([year, month, day].join("-") === date && hour + ":" + minute === time) return instant;
  }
  return NaN;
}

export function price({date, time, category, service, promo = "", miles = 0, units = 0,
                       bookedOn = today(), scheduledOn = bookedOn, taxBps = 0}) {
  const items = Object.hasOwn(catalog, category) ? catalog[category] : {};
  const base = Object.hasOwn(items, service) ? items[service] : 0;
  const day = new Date(date + "T12:00:00Z").getUTCDay();
  const sameDay = date === scheduledOn ? 2500 : 0;
  const afterHours = time > "20:00" ? 3500 : 0;
  const weekend = day === 0 || day === 6 ? 2000 : 0;
  const travel = Math.max(0, Math.round(miles * 100) - 1500);
  const labor = units * 4250;
  if (promo && (promo.trim().toUpperCase() !== "HOLIDAY10" || bookedOn < "2026-12-17"
      || bookedOn > "2026-12-31" || date > "2027-01-15" || date < bookedOn)) {
    throw new RangeError("Use HOLIDAY10 for bookings December 17–31, 2026 with visits by January 15, 2027.");
  }
  const discount = promo ? Math.min(2500, Math.round((base + labor) / 10)) : 0;
  const subtotal = base + labor - discount + sameDay + afterHours + weekend + travel;
  const tax = Math.round(subtotal * taxBps / 10000);
  const total = subtotal + tax;
  const deposit = 3500;
  return {base, sameDay, afterHours, weekend, travel, labor, discount, tax, total, deposit, balance: total - deposit};
}
