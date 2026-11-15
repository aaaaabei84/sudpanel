package com.sudpanel.web;

import com.sudpanel.api.ApiCaseGroup;
import com.sudpanel.api.ApiSpec;
import com.sudpanel.perf.PerfApiCatalog;
import jakarta.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.Map;
import org.springframework.web.bind.annotation.*;

/** The small interface-management surface owned by performance testing. */
@RestController
@RequestMapping("/api/perf/interfaces")
public class PerfApiController {
    private final PerfApiCatalog catalog;
    public PerfApiController(PerfApiCatalog catalog) { this.catalog = catalog; }
    public record Name(String name) {}
    private void local(HttpServletRequest request) { LocalDeviceAccess.require(request); }

    @GetMapping("/state") public Map<String,Object> state(HttpServletRequest request) {
        local(request); return catalog.state();
    }
    @PutMapping("/selection") public Map<String,Object> selection(@RequestBody PerfApiCatalog.Selection input, HttpServletRequest request) {
        local(request); return catalog.select(input);
    }
    @GetMapping("/groups") public List<ApiCaseGroup> groups(HttpServletRequest request) {
        local(request); return catalog.repo().listCaseGroups();
    }
    @PostMapping("/groups") public ApiCaseGroup addGroup(@RequestBody PerfApiCatalog.GroupInput input, HttpServletRequest request) {
        local(request); return catalog.saveGroup(null, input);
    }
    @PutMapping("/groups/{id}") public ApiCaseGroup group(@PathVariable long id, @RequestBody PerfApiCatalog.GroupInput input, HttpServletRequest request) {
        local(request); return catalog.saveGroup(id, input);
    }
    @GetMapping("/groups/{id}/binding") public PerfApiCatalog.Binding binding(@PathVariable long id, HttpServletRequest request) {
        local(request); return catalog.binding(id);
    }
    @PutMapping("/groups/{id}/binding") public PerfApiCatalog.Binding saveBinding(@PathVariable long id, @RequestBody PerfApiCatalog.Binding input, HttpServletRequest request) {
        local(request); return catalog.saveBinding(id, input);
    }
    @DeleteMapping("/groups/{id}") public Map<String,Boolean> deleteGroup(@PathVariable long id, HttpServletRequest request) {
        local(request); catalog.deleteGroup(id); return Map.of("ok", true);
    }
    @GetMapping("/env-groups") public List<Map<String,Object>> envGroups(HttpServletRequest request) {
        local(request); return catalog.environmentGroups();
    }
    @PostMapping("/env-groups") public Map<String,Object> addEnvironmentGroup(@RequestBody Name input, HttpServletRequest request) {
        local(request); return catalog.saveEnvironmentGroup(null, input.name());
    }
    @PutMapping("/env-groups/{id}") public Map<String,Object> environmentGroup(@PathVariable long id, @RequestBody Name input, HttpServletRequest request) {
        local(request); return catalog.saveEnvironmentGroup(id, input.name());
    }
    @DeleteMapping("/env-groups/{id}") public Map<String,Boolean> deleteEnvironmentGroup(@PathVariable long id, HttpServletRequest request) {
        local(request); catalog.deleteEnvironmentGroup(id); return Map.of("ok", true);
    }
    @GetMapping("/environments") public List<Map<String,Object>> environments(HttpServletRequest request) {
        local(request); return catalog.environments();
    }
    @GetMapping("/environments/{id}") public Map<String,Object> environment(@PathVariable long id, HttpServletRequest request) {
        local(request); return catalog.environment(id);
    }
    @PostMapping("/environments") public Map<String,Object> addEnvironment(@RequestBody PerfApiCatalog.EnvInput input, HttpServletRequest request) {
        local(request); return catalog.saveEnvironment(null, input);
    }
    @PutMapping("/environments/{id}") public Map<String,Object> environment(@PathVariable long id, @RequestBody PerfApiCatalog.EnvInput input, HttpServletRequest request) {
        local(request); return catalog.saveEnvironment(id, input);
    }
    @DeleteMapping("/environments/{id}") public Map<String,Boolean> deleteEnvironment(@PathVariable long id, HttpServletRequest request) {
        local(request); catalog.deleteEnvironment(id); return Map.of("ok", true);
    }
    @GetMapping("/cases") public List<ApiSpec> cases(HttpServletRequest request) {
        local(request); return catalog.repo().listCases();
    }
    @PostMapping("/cases") public ApiSpec addCase(@RequestBody ApiSpec input, HttpServletRequest request) {
        local(request); return catalog.saveCase(null, input);
    }
    @PutMapping("/cases/{id}") public ApiSpec updateCase(@PathVariable long id, @RequestBody ApiSpec input, HttpServletRequest request) {
        local(request); return catalog.saveCase(id, input);
    }
    @DeleteMapping("/cases/{id}") public Map<String,Boolean> deleteCase(@PathVariable long id, HttpServletRequest request) {
        local(request); catalog.deleteCase(id); return Map.of("ok", true);
    }
}
