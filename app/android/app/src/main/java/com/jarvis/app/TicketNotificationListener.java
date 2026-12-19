package com.jarvis.app;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;

import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;

/**
 * 票务/邮件通知监听：读取 12306 等 App 的出票/购票通知、邮箱 App 的新邮件通知，
 * 通过 NotifyService 的 WebSocket 以 device_event 转发给 Bridge：
 * 票务 → 自动更新行程规划并建提醒；邮件 → 触发邮件监控流程（拉取正文按规则分类）。
 *
 * 只监听票务相关 App + 含关键词的通知；不保留与票务无关的通知内容。
 * 需要用户在系统设置里开启「通知使用权」（一次性授权）。
 */
public class TicketNotificationListener extends NotificationListenerService {

    private static final Map<String, String> APP_LABELS = new HashMap<>();
    static {
        APP_LABELS.put("com.MobileTicket", "铁路12306");
        APP_LABELS.put("com.tencent.mm", "微信");
        APP_LABELS.put("com.eg.android.AlipayGphone", "支付宝");
        APP_LABELS.put("ctrip.android.view", "携程");
        APP_LABELS.put("com.tongcheng.android", "同程");
        APP_LABELS.put("com.taobao.trip", "飞猪");
        APP_LABELS.put("com.Qunar", "去哪儿");
        APP_LABELS.put("com.yipiao", "智行");
    }

    /** 邮箱类 App：任何新邮件通知都转发给 Bridge 触发邮件检查（不要求关键词）。 */
    private static final Map<String, String> MAIL_APP_LABELS = new HashMap<>();
    static {
        MAIL_APP_LABELS.put("com.netease.mail", "网易邮箱大师");
        MAIL_APP_LABELS.put("com.tencent.androidqqmail", "QQ邮箱");
        MAIL_APP_LABELS.put("com.android.email", "系统邮箱");
        MAIL_APP_LABELS.put("com.coloros.email", "OPPO 邮件");
        MAIL_APP_LABELS.put("com.microsoft.office.outlook", "Outlook");
        MAIL_APP_LABELS.put("com.google.android.gm", "Gmail");
    }

    /** 支付类 App：微信支付、支付宝、云闪付、常见银行 App 的支付通知 → 自动记账。 */
    private static final Map<String, String> PAYMENT_APP_LABELS = new HashMap<>();
    static {
        PAYMENT_APP_LABELS.put("com.tencent.mm", "微信");
        PAYMENT_APP_LABELS.put("com.eg.android.AlipayGphone", "支付宝");
        PAYMENT_APP_LABELS.put("com.unionpay", "云闪付");
        PAYMENT_APP_LABELS.put("com.android.bankabc", "中国农业银行");
        PAYMENT_APP_LABELS.put("com.icbc", "中国工商银行");
        PAYMENT_APP_LABELS.put("com.icbc.android", "中国工商银行");
        PAYMENT_APP_LABELS.put("com.chinamworld.main", "中国建设银行");
        PAYMENT_APP_LABELS.put("cmb.pb", "招商银行");
        PAYMENT_APP_LABELS.put("com.chinamworld.bocmbci", "中国银行");
        PAYMENT_APP_LABELS.put("com.bankcomm.Bankcomm", "交通银行");
        PAYMENT_APP_LABELS.put("com.yitong.mbank.psbc", "中国邮政储蓄银行");
    }

    private static final String[] KEYWORDS_12306 = {
            "出票", "购票", "车票", "候补", "改签", "退票", "列车", "车次", "检票", "抢票", "订单"
    };
    private static final String[] KEYWORDS_OTHER = {
            "12306", "铁路", "出票成功", "购票成功", "候补购票", "候补兑现", "车票订单", "列车车票"
    };
    private static final long DEDUPE_WINDOW_MS = 6 * 3600_000L;

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        try {
            NotifyService.flushPendingDeviceEvents(this);
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onListenerDisconnected() {
        super.onListenerDisconnected();
        try {
            NotificationListenerService.requestRebind(new ComponentName(this, TicketNotificationListener.class));
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onNotificationPosted(StatusBarNotification sbn) {
        try {
            if (sbn == null) return;
            String pkg = sbn.getPackageName();
            String ticketApp = APP_LABELS.get(pkg);
            String mailApp = MAIL_APP_LABELS.get(pkg);
            String paymentApp = PAYMENT_APP_LABELS.get(pkg);
            if (ticketApp == null && mailApp == null && paymentApp == null) return;

            Notification n = sbn.getNotification();
            if (n == null || n.extras == null) return;
            // 跳过常驻通知（抢票进度条之类会频繁刷新）
            if ((n.flags & Notification.FLAG_ONGOING_EVENT) != 0) return;
            // 票务/支付只认单条通知；邮件 App 的汇总通知（「N 封新邮件」）也算新邮件触发
            if (mailApp == null && (n.flags & Notification.FLAG_GROUP_SUMMARY) != 0) return;

            String title = charSeqText(n.extras.getCharSequence(Notification.EXTRA_TITLE));
            String body = extractBody(n.extras);
            String full = (title + "\n" + body).trim();
            if (full.isEmpty()) return;

            String kind = null;
            String appLabel = null;
            if (mailApp != null) {
                kind = "email_notification";
                appLabel = mailApp;
            } else if (ticketApp != null && looksLikeTicket(pkg, full)) {
                kind = "ticket_notification";
                appLabel = ticketApp;
            }
            if (kind == null && paymentApp != null && looksLikePayment(pkg, full)) {
                kind = "payment_notification";
                appLabel = paymentApp;
            }
            if (kind == null) return;

            String signature = signatureOf(pkg, full);
            if (isDuplicate(this, signature)) return;

            long now = System.currentTimeMillis();
            JSONObject event = new JSONObject();
            event.put("id", "evt_" + now + "_" + signature.substring(0, 8));
            event.put("kind", kind);
            event.put("package", pkg);
            event.put("app", appLabel);
            event.put("title", title.length() > 120 ? title.substring(0, 120) : title);
            event.put("text", body.isEmpty() ? title : body);
            event.put("at", now);

            NotifyService.queueDeviceEvent(this, event);
            NotifyService.flushPendingDeviceEvents(this);
        } catch (Exception ignored) {
        }
    }

    /** 通知正文：EXTRA_TEXT / BIG_TEXT / SUB_TEXT / SUMMARY_TEXT / TEXT_LINES 去重拼接。 */
    private static String extractBody(Bundle extras) {
        List<String> parts = new ArrayList<>();
        addPart(parts, extras.getCharSequence(Notification.EXTRA_TEXT));
        addPart(parts, extras.getCharSequence(Notification.EXTRA_BIG_TEXT));
        addPart(parts, extras.getCharSequence(Notification.EXTRA_SUB_TEXT));
        addPart(parts, extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT));
        CharSequence[] lines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES);
        if (lines != null) {
            for (CharSequence line : lines) addPart(parts, line);
        }
        StringBuilder sb = new StringBuilder();
        for (String part : parts) {
            if (sb.length() > 0) sb.append('\n');
            sb.append(part);
        }
        if (sb.length() > 1500) sb.setLength(1500);
        return sb.toString();
    }

    private static void addPart(List<String> parts, CharSequence seq) {
        if (seq == null) return;
        String text = seq.toString().trim();
        if (text.isEmpty() || parts.contains(text)) return;
        parts.add(text);
    }

    private static String charSeqText(CharSequence seq) {
        return seq == null ? "" : seq.toString().trim();
    }

    /** 12306 的通知宽一些；微信/支付宝等渠道只有强票务关键词才转发，避免聊天误报。 */
    private static boolean looksLikeTicket(String pkg, String text) {
        if (text == null || text.isEmpty()) return false;
        if ("com.MobileTicket".equals(pkg)) {
            for (String keyword : KEYWORDS_12306) {
                if (text.contains(keyword)) return true;
            }
            return text.matches("(?s).*\\b[GDCZTK]\\d{1,4}\\b.*");
        }
        for (String keyword : KEYWORDS_OTHER) {
            if (text.contains(keyword)) return true;
        }
        return text.contains("车票")
                && (text.contains("出票") || text.contains("购票") || text.contains("改签"));
    }

    private static final String[] PAYMENT_KEYWORDS = {
            "支付", "付款", "收款", "到账", "消费", "交易", "扣款", "转账", "入账", "退款", "退货", "支出"
    };

    /** 支付通知初筛：带金额 + 支付类词；微信还要求命中微信支付相关字样，避免普通聊天误报。 */
    private static boolean looksLikePayment(String pkg, String text) {
        if (text == null || text.isEmpty()) return false;
        boolean hasAmount = text.matches("(?s).*(¥|￥|人民币|\\d+(?:\\.\\d{1,2})?\\s*元|\\d+\\.\\d{2}).*");
        if (!hasAmount) return false;
        boolean hasWord = false;
        for (String keyword : PAYMENT_KEYWORDS) {
            if (text.contains(keyword)) { hasWord = true; break; }
        }
        if (!hasWord) return false;
        if ("com.tencent.mm".equals(pkg)) {
            return text.contains("微信支付") || text.contains("支付凭证") || text.contains("收款到账")
                    || text.contains("支付成功") || text.contains("付款成功");
        }
        return true;
    }

    private static String signatureOf(String pkg, String text) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            byte[] bytes = digest.digest((pkg + "|" + text).getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < 8; i++) sb.append(String.format("%02x", bytes[i]));
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString((pkg + "|" + text).hashCode());
        }
    }

    /** 同一内容 6 小时内只转发一次（通知更新/重复推送不重复触发）。 */
    private static boolean isDuplicate(Context context, String signature) {
        try {
            SharedPreferences sp = context.getSharedPreferences("jarvis", Context.MODE_PRIVATE);
            JSONObject seen;
            try {
                seen = new JSONObject(sp.getString("listenerSeenTickets", "{}"));
            } catch (Exception e) {
                seen = new JSONObject();
            }
            long now = System.currentTimeMillis();
            long last = seen.optLong(signature, 0L);
            JSONObject next = new JSONObject();
            Iterator<String> keys = seen.keys();
            while (keys.hasNext()) {
                String key = keys.next();
                long at = seen.optLong(key, 0L);
                if (now - at < 24 * 3600_000L) next.put(key, at);
            }
            next.put(signature, now);
            sp.edit().putString("listenerSeenTickets", next.toString()).apply();
            return last > 0 && now - last < DEDUPE_WINDOW_MS;
        } catch (Exception e) {
            return false;
        }
    }

    /** 系统「通知使用权」里是否已勾选 Jarvis。 */
    public static boolean isEnabled(Context context) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                if (manager != null && manager.isNotificationListenerAccessGranted(
                        new ComponentName(context, TicketNotificationListener.class))) {
                    return true;
                }
            }
        } catch (Exception ignored) {
        }
        try {
            String flat = Settings.Secure.getString(context.getContentResolver(), "enabled_notification_listeners");
            if (flat == null) return false;
            String pkg = context.getPackageName();
            for (String part : flat.split(":")) {
                if (part.startsWith(pkg + "/")) return true;
            }
        } catch (Exception ignored) {
        }
        return false;
    }
}
