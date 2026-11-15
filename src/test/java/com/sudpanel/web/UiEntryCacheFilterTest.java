package com.sudpanel.web;

import static org.assertj.core.api.Assertions.assertThat;

import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

class UiEntryCacheFilterTest {
    @Test void entryCannotReturnOldCachedHtmlAfterRollback() throws Exception {
        var filter = new UiEntryCacheFilter();
        for (String path : new String[]{"/", "/index.html"}) {
            var request = new MockHttpServletRequest("GET", path);
            request.addHeader("If-Modified-Since", "Sun, 25 Oct 2026 12:00:00 GMT");
            request.addHeader("If-None-Match", "old-build");
            var response = new MockHttpServletResponse();
            filter.doFilter(request, response, (req, res) -> {
                var current = (HttpServletRequest) req;
                assertThat(current.getHeader("If-None-Match")).isNull();
                assertThat(current.getDateHeader("If-Modified-Since")).isEqualTo(-1);
                assertThat(current.getHeaders("If-Modified-Since").hasMoreElements()).isFalse();
                res.getWriter().write("current-build");
            });
            assertThat(response.getHeader("Cache-Control")).contains("no-store");
            assertThat(response.getContentAsString()).isEqualTo("current-build");
        }
    }

    @Test void contentHashedAssetsKeepTheirOriginalCacheSemantics() throws Exception {
        var request = new MockHttpServletRequest("GET", "/assets/index-current.js");
        request.addHeader("If-None-Match", "current-build");
        var response = new MockHttpServletResponse();
        new UiEntryCacheFilter().doFilter(request, response, (req, res) ->
                assertThat(((HttpServletRequest) req).getHeader("If-None-Match")).isEqualTo("current-build"));
        assertThat(response.getHeader("Cache-Control")).isNull();
    }
}
