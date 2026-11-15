package com.sudpanel.web;

import com.sudpanel.perf.PerfTimelineStore;
import java.util.Map;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/api/perf/runs/{run}/games/{game}/timeline")
public class PerfTimelineController {
    private final PerfTimelineStore store;
    public PerfTimelineController(PerfTimelineStore store) { this.store=store; }

    @GetMapping("/samples.csv")
    public void samples(@PathVariable long run,@PathVariable long game,jakarta.servlet.http.HttpServletResponse response)
            throws java.io.IOException {
        response.setContentType("text/csv;charset=UTF-8");
        response.setHeader("Content-Disposition","attachment; filename=\"SudPanel-timeline-"+run+"-"+game+".csv\"");
        store.csv(run,game,response.getOutputStream());
    }

    @GetMapping
    public Map<String,Object> timeline(@PathVariable long run,@PathVariable long game,
            @RequestParam(required=false) Long from,@RequestParam(required=false) Long until,
            @RequestParam(defaultValue="false") boolean raw) {
        return store.view(run,game,from,until,raw);
    }
}
