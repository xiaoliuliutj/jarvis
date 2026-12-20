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

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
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

    /** 监听服务是否真正连上了系统（与「通知使用权已授权」是两回事）。 */
    private static volatile boolean connected = false;
    private static volatile long lastConnectedAt = 0;
    private static volatile long lastDisconnectedAt = 0;

    public static boolean isConnected() {
        return connected;
    }

    @Override
    public void onListenerConnected() {
        super.onListenerConnected();
        connected = true;
        lastConnectedAt = System.currentTimeMillis();
        try {
            NotifyService.flushPendingDeviceEvents(this);
        } catch (Exception ignored) {
        }
    }

    @Override
    public void onListenerDisconnected() {
        super.onListenerDisconnected();
        connected = false;
        lastDisconnectedAt = System.currentTimeMillis();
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
            String appLabel = mailApp != null ? mailApp : (ticketApp != null ? ticketApp : paymentApp);

            Notification n = sbn.getNotification();
            if (n == null || n.extras == null) return;
            boolean ongoing = (n.flags & Notification.FLAG_ONGOING_EVENT) != 0;
            boolean summaryFlag = (n.flags & Notification.FLAG_GROUP_SUMMARY) != 0;

            String title = charSeqText(n.extras.getCharSequence(Notification.EXTRA_TITLE));
            String body = extractBody(n.extras);
            String full = (title + "\n" + body).trim();

            // 调试留痕：白名单 App 的通知（最多最近 8 条）记在本地，android_app_status 可以查看
            if (ongoing) {
                recordNotificationDebug(this, appLabel, pkg, title, body, true, summaryFlag, "skip:ongoing");
                return;
            }
            if (full.isEmpty()) {
                recordNotificationDebug(this, appLabel, pkg, title, body, false, summaryFlag, "skip:empty");
                return;
            }
            // 票务只认单条通知；支付/邮件允许汇总通知通过严格关键词过滤（有些 App 只有一条汇总通知）
            if (mailApp == null && paymentApp == null && summaryFlag) {
                recordNotificationDebug(this, appLabel, pkg, title, body, false, true, "skip:summary");
                return;
            }

            String kind = null;
            if (mailApp != null) {
                kind = "email_notification";
            } else if (ticketApp != null && looksLikeTicket(pkg, full)) {
                kind = "ticket_notification";
            }
            if (kind == null && paymentApp != null && looksLikePayment(pkg, full)) {
                kind = "payment_notification";
            }
            if (kind == null) {
                recordNotificationDebug(this, appLabel, pkg, title, body, false, summaryFlag, "filtered");
                return;
            }

            String signature = signatureOf(pkg, full);
            if (isDuplicate(this, signature)) {
                recordNotificationDebug(this, appLabel, pkg, title, body, false, summaryFlag, "dup");
                return;
            }

            long now = System.currentTimeMillis();
            JSONObject event = new JSONObject();
            event.put("id", "evt_" + now + "_" + signature.substring(0, 8));
            event.put("kind", kind);
            event.put("package", pkg);
            event.put("app", appLabel);
            event.put("title", title.length() > 120 ? title.substring(0, 120) : title);
            event.put("text", body.isEmpty() ? title : body);
            event.put("at", now);

            recordNotificationDebug(this, appLabel, pkg, title, body, false, summaryFlag, "accepted:" + kind);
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

    // ── 通知监听诊断（本地留痕，只记白名单 App，最多 8 条） ──────────────────

    private static final Object DEBUG_LOCK = new Object();

    private static String cutText(String s, int max) {
        if (s == null) return "";
        String v = s.replace('\n', ' ').replace('\r', ' ').trim();
        return v.length() > max ? v.substring(0, max) + "…" : v;
    }

    private static String timeText(long ts) {
        try {
            return new SimpleDateFormat("MM-dd HH:mm:ss", Locale.getDefault()).format(new Date(ts));
        } catch (Exception e) {
            return "";
        }
    }

    private static void recordNotificationDebug(Context ctx, String app, String pkg, String title, String text,
                                                 boolean ongoing, boolean summary, String verdict) {
        synchronized (DEBUG_LOCK) {
            try {
                SharedPreferences sp = ctx.getSharedPreferences("jarvis", Context.MODE_PRIVATE);
                JSONArray arr;
                try {
                    arr = new JSONArray(sp.getString("notifDebug", "[]"));
                } catch (Exception e) {
                    arr = new JSONArray();
                }
                JSONObject o = new JSONObject();
                o.put("ts", System.currentTimeMillis());
                o.put("app", app == null ? "" : app);
                o.put("pkg", pkg == null ? "" : pkg);
                o.put("title", cutText(title, 60));
                o.put("text", cutText(text, 160));
                o.put("flags", ((ongoing ? "ongoing " : "") + (summary ? "summary" : "")).trim());
                o.put("verdict", verdict == null ? "" : verdict);
                arr.put(o);
                while (arr.length() > 8) arr.remove(0);
                sp.edit().putString("notifDebug", arr.toString()).apply();
            } catch (Exception ignored) {
            }
        }
    }

    /** 供 android_app_status 输出：监听连接状态 + 待发队列 + 最近白名单通知及处理结果。 */
    public static String getDebugSummary(Context ctx) {
        StringBuilder sb = new StringBuilder();
        sb.append("监听服务连接：").append(connected ? "已连接" : "未连接");
        if (lastConnectedAt > 0) sb.append("（最近连接 ").append(timeText(lastConnectedAt)).append("）");
        if (lastDisconnectedAt > 0) sb.append("（最近断开 ").append(timeText(lastDisconnectedAt)).append("）");
        sb.append("\n");
        try {
            SharedPreferences sp = ctx.getSharedPreferences("jarvis", Context.MODE_PRIVATE);
            int pending = 0;
            try {
                pending = new JSONArray(sp.getString("pendingDeviceEvents", "[]")).length();
            } catch (Exception ignored) {
            }
            sb.append("待发事件队列：").append(pending).append(" 条\n");
            JSONArray arr;
            try {
                arr = new JSONArray(sp.getString("notifDebug", "[]"));
            } catch (Exception e) {
                arr = new JSONArray();
            }
            if (arr.length() == 0) {
                sb.append("最近白名单通知：无记录");
            } else {
                sb.append("最近白名单通知（最新在前）：");
                for (int i = arr.length() - 1; i >= 0; i--) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    String flags = o.optString("flags", "");
                    sb.append("\n- ").append(timeText(o.optLong("ts", 0)))
                            .append(" [").append(o.optString("app", "")).append("] ")
                            .append(o.optString("verdict", ""));
                    if (!flags.isEmpty()) sb.append("（").append(flags).append("）");
                    sb.append("：").append(o.optString("title", "")).append(" | ").append(o.optString("text", ""));
                }
            }
        } catch (Exception ignored) {
        }
        return sb.toString();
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
