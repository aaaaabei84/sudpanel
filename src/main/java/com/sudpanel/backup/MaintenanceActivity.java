package com.sudpanel.backup;
import com.sudpanel.perf.PerfRunService;
import com.sudpanel.perf.PerfMonitorService;
import com.sudpanel.runner.RunService;
import com.sudpanel.api.ApiRunner;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.stereotype.Component;
@Component
public class MaintenanceActivity {
    private final ObjectProvider<RunService> function;private final ObjectProvider<PerfRunService> perf;private final ObjectProvider<ApiRunner> api;
    private ObjectProvider<PerfMonitorService> monitor;
    private ObjectProvider<com.sudpanel.walkthrough.WalkthroughService> walkthrough;
    private ObjectProvider<com.sudpanel.visibility.VisibilityService> visibility;
    public MaintenanceActivity(ObjectProvider<RunService> function,ObjectProvider<PerfRunService> perf,ObjectProvider<ApiRunner> api){this.function=function;this.perf=perf;this.api=api;}
    @org.springframework.beans.factory.annotation.Autowired(required=false)
    public void setMonitor(ObjectProvider<PerfMonitorService> monitor){this.monitor=monitor;}
    @org.springframework.beans.factory.annotation.Autowired(required=false)
    public void setWalkthrough(ObjectProvider<com.sudpanel.walkthrough.WalkthroughService> walkthrough){this.walkthrough=walkthrough;}
    @org.springframework.beans.factory.annotation.Autowired(required=false)
    public void setVisibility(ObjectProvider<com.sudpanel.visibility.VisibilityService> visibility){this.visibility=visibility;}
    private ObjectProvider<com.sudpanel.walkthrough.UiActionService> actions;
    @org.springframework.beans.factory.annotation.Autowired(required=false)
    public void setUiActions(ObjectProvider<com.sudpanel.walkthrough.UiActionService> actions){this.actions=actions;}
    @org.springframework.beans.factory.annotation.Autowired
    private ObjectProvider<com.sudpanel.demo.AndroidDemoRuns> demos;
    public boolean busy(){if(demos!=null && demos.getIfAvailable()!=null && demos.getObject().busy())return true;if(actions!=null && actions.getIfAvailable()!=null && actions.getObject().busy())return true;var f=function.getIfAvailable();var p=perf.getIfAvailable();var a=api.getIfAvailable();var m=monitor==null?null:monitor.getIfAvailable();var w=walkthrough==null?null:walkthrough.getIfAvailable();var v=visibility==null?null:visibility.getIfAvailable();return a!=null&&a.hasExecutionOwner()|| f!=null&&f.hasExecutionOwner()||p!=null&&p.hasExecutionOwner()||m!=null&&m.hasExecutionOwner()||w!=null&&w.hasExecutionOwner()||v!=null&&v.hasExecutionOwner();}
}
