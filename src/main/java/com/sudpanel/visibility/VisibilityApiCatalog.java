package com.sudpanel.visibility;

import com.sudpanel.api.*;
import com.sudpanel.config.AppProperties;
import com.sudpanel.perf.PerfApiCatalog;
import com.sudpanel.perf.PerfRepository;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

/** 显隐专用接口及环境副本，第一次从性能目录复制后独立维护。 */
@Service
public class VisibilityApiCatalog extends ModuleApiCatalog {
    public static final String GROUP_KEY="visibility_interface_group";
    public static final String ENV_KEY="visibility_interface_env";
    private static final String MIGRATION_KEY="visibility_interface_migrated_v1";
    private static final List<String> ROLE_KEYS=List.of("visibility_case_batch","visibility_case_start",
            "visibility_case_end","visibility_case_clear","visibility_case_runaway");

    public VisibilityApiCatalog(JdbcTemplate db,PerfRepository settings,PerfApiCatalog source,AppProperties props,
                                @Value("${sudpanel.api.proxy:}") String proxy){
        super(db,settings,props,proxy,"visibility","UI显隐",ROLE_KEYS,
                List.of("批量加入","游戏开始","游戏结束","房间清理","逃跑"),Set.of(0,1,3),Set.of(4));
        synchronized(source){migrate(source);migrateStart(source);}
        migrateCleanupTimeout();
        migrateRunaway();
    }

    private void migrateRunaway(){
        tx.executeWithoutResult(status->{
            String key="visibility_runaway_v4";
            if("1".equals(perf.getSetting(key)))return;
            Selection current=selection();
            if(current.groupId()==null)return;
            Long escape=unique(repository.listCases().stream().filter(c->Objects.equals(c.groupId(),current.groupId())).toList(),"逃跑");
            if(escape==null){
                // 只复制当前平台已有的逃跑模板，不导入原分组或修改接口测试本体。
                var candidates=db.queryForList("SELECT id FROM api_case WHERE name='逃跑' AND enabled=1 ORDER BY id LIMIT 2",Long.class);
                if(candidates.size()==1){
                    var columns=db.queryForList("PRAGMA table_info(api_case)").stream().map(row->row.get("name").toString()).filter(name->!name.equals("id")).toList();
                    String names=String.join(",",columns.stream().map(name->"\""+name+"\"").toList());
                    db.update("INSERT INTO visibility_api_case("+names+") SELECT "+names+" FROM api_case WHERE id=?",candidates.getFirst());
                    escape=db.queryForObject("SELECT last_insert_rowid()",Long.class);
                    String now=java.time.Instant.now().toString();
                    db.update("UPDATE visibility_api_case SET group_id=?,timeout_ms=30000,created_at=?,updated_at=? WHERE id=?",current.groupId(),now,now,escape);
                }
            }
            if(escape!=null){
                perf.putSetting(ROLE_KEYS.get(4),escape.toString());
                writeBinding(new Selection(current.groupId(),current.envId(),current.caseBatch(),current.caseStart(),null,current.caseClear(),escape));
                perf.putSetting(key,"1");
            }
        });
    }
    private void migrateCleanupTimeout(){
        tx.executeWithoutResult(status->{
            String key="visibility_cleanup_timeout_v3";
            if("1".equals(perf.getSetting(key)))return;
            Long clear=selection().caseClear();
            if(clear!=null)db.update("UPDATE visibility_api_case SET timeout_ms=30000,updated_at=? WHERE id=?",
                    java.time.Instant.now().toString(),clear);
            perf.putSetting(key,"1");
        });
    }
    private void migrateStart(PerfApiCatalog source){
        tx.executeWithoutResult(status->{
            String key="visibility_interface_start_v2";
            if("1".equals(perf.getSetting(key)))return;
            Selection current=selection();
            Long start=current.caseStart();
            if(start==null){
                var candidates=repository.listCases().stream().filter(c->Objects.equals(c.groupId(),current.groupId())).toList();
                start=unique(candidates,"游戏开始");
                Long sourceId=source.selection().caseStart();
                if(start==null && sourceId!=null && current.groupId()!=null){
                    var original=source.repo().getCase(sourceId);
                    if(original!=null){
                        var copy=repository.createCase(new ApiSpec(null,original.name(),original.method(),original.url(),original.headers(),original.body(),
                                original.note(),original.expectStatus(),original.expectCode(),original.timeoutMs(),original.insecure(),original.enabled(),
                                current.groupId(),original.asserts(),original.options()));
                        start=copy.id();
                        // 保留已有显隐凭据，补齐新模板引用的缺失本地资源。
                        for(String suffix:List.of("file","secret_reference","http_profile")){
                            String where=" WHERE NOT EXISTS (SELECT 1 FROM visibility_api_"+suffix+" v WHERE v.id=perf_api_"+suffix+".id)";
                            if(!suffix.equals("file"))where+=" AND env_id IN (SELECT id FROM visibility_api_env)";
                            copyTable(suffix,where);
                        }
                    }
                }
            }
            perf.putSetting(ROLE_KEYS.get(1),Objects.toString(start,""));
            if(current.groupId()!=null)writeBinding(new Selection(current.groupId(),current.envId(),current.caseBatch(),start,null,current.caseClear()));
            perf.putSetting(key,"1");
        });
    }
    private void copyTable(String suffix,String where,Object... args){
        String source="perf_api_"+suffix,target="visibility_api_"+suffix;
        var columns=db.queryForList("PRAGMA table_info("+source+")").stream().map(row->row.get("name").toString()).toList();
        if(columns.isEmpty())throw new IllegalStateException("性能接口目录缺少迁移来源");
        String joined=String.join(",",columns.stream().map(name->"\""+name+"\"").toList());
        db.update("INSERT INTO "+target+"("+joined+") SELECT "+joined+" FROM "+source+where,args);
    }

    private void migrate(PerfApiCatalog source){
        tx.executeWithoutResult(status->{
            if("1".equals(perf.getSetting(MIGRATION_KEY)))return;
            Selection selected=source.selection();
            Set<Long> ids=new LinkedHashSet<>();
            for(Long id:Arrays.asList(selected.caseBatch(),selected.caseClear()))
                if(id!=null&&source.repo().getCase(id)!=null)ids.add(id);
            for(String suffix:List.of("env","sign","var","secret_reference","http_profile","code","file")){
                db.update("DELETE FROM visibility_api_"+suffix);
                copyTable(suffix,"");
            }
            db.update("DELETE FROM visibility_api_case");
            db.update("DELETE FROM visibility_api_case_group");
            if(!ids.isEmpty())copyTable("case"," WHERE id IN ("+String.join(",",Collections.nCopies(ids.size(),"?"))+")",ids.toArray());
            long group=repository.createCaseGroup("默认流程",null).id();
            db.update("UPDATE visibility_api_case SET group_id=?",group);
            db.update("DELETE FROM visibility_interface_env_membership");
            db.update("DELETE FROM visibility_interface_env_group");
            db.update("INSERT INTO visibility_interface_env_group(id,name) SELECT id,name FROM perf_interface_env_group");
            db.update("INSERT INTO visibility_interface_env_membership(env_id,group_id) SELECT env_id,group_id FROM perf_interface_env_membership");
            Long environment=selected.envId();
            if(environment!=null)repository.getEnv(environment);
            Long batch=ids.contains(selected.caseBatch())?selected.caseBatch():null;
            Long clear=ids.contains(selected.caseClear())?selected.caseClear():null;
            perf.putSetting(GROUP_KEY,Long.toString(group));
            perf.putSetting(ENV_KEY,Objects.toString(environment,""));
            perf.putSetting(ROLE_KEYS.get(0),Objects.toString(batch,""));
            perf.putSetting(ROLE_KEYS.get(1),"");
            perf.putSetting(ROLE_KEYS.get(2),"");
            perf.putSetting(ROLE_KEYS.get(3),Objects.toString(clear,""));
            writeBinding(new Selection(group,environment,batch,null,null,clear));
            perf.putSetting(MIGRATION_KEY,"1");
        });
    }
}
