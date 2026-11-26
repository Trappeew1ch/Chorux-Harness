export const CLIENT_PERFORMANCE_METRICS = ["chat_first_content_cold", "chat_first_content_cached", "chat_stream_reconnect"] as const;
export type ClientPerformanceMetric = typeof CLIENT_PERFORMANCE_METRICS[number];
export type PerformanceMetric = ClientPerformanceMetric | "provider_first_token" | "run_first_visible";
