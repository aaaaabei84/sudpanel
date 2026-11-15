package com.sudpanel.api;

import java.util.List;

/** 数组顺序就是执行顺序。末尾清理在普通步骤后兜底，原位清理遵循普通步骤策略。 */
public record ApiScenario(Long id, String name, List<Step> steps) {
    public record Step(String key, String name, Long caseId, Long envId,
                       String onFailure, boolean cleanup, List<ApiExtractor> extractors, boolean independent, Long delayMs, Poll poll,
                       ApiSpec caseSnapshot, Boolean cleanupAtEnd) {
        public Step(String key, String name, Long caseId, Long envId, String onFailure, boolean cleanup,
                    List<ApiExtractor> extractors, boolean independent, Long delayMs, Poll poll) {
            this(key, name, caseId, envId, onFailure, cleanup, extractors, independent, delayMs, poll, null, null);
        }
        public Step(String key, String name, Long caseId, Long envId, String onFailure, boolean cleanup, List<ApiExtractor> extractors, boolean independent) {
            this(key, name, caseId, envId, onFailure, cleanup, extractors, independent, null, null);
        }
        public Step(String key, String name, Long caseId, Long envId, String onFailure,
                    boolean cleanup, List<ApiExtractor> extractors) {
            this(key, name, caseId, envId, onFailure, cleanup, extractors, false);
        }
        /** 缺省保持旧场景的末尾兜底语义；原位清理不会在 finally 再执行一次。 */
        @com.fasterxml.jackson.annotation.JsonIgnore
        public boolean isFinalCleanup() { return cleanup && !Boolean.FALSE.equals(cleanupAtEnd); }
    }
    public record Poll(Integer maxAttempts, Long intervalMs, Long timeoutMs, String untilAsserts) {}
}
