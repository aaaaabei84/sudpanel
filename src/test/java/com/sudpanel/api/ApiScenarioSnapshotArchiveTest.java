package com.sudpanel.api;

import static org.assertj.core.api.Assertions.*;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sudpanel.api.configarchive.ApiConfigArchive;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/** 私有步骤只作配置往返；全部为独立 SQLite 和虚构模板，不发送 HTTP。 */
class ApiScenarioSnapshotArchiveTest {
    @TempDir Path dir;
    JdbcTemplate jdbc;
    ApiRepository repo;
    ApiConfigArchive archive;
    final ObjectMapper json=new ObjectMapper();
    static final String PRIVATE_ASSERT="[{\"path\":\"/ready\",\"op\":\"equals\",\"expect\":\"true\"}]";

    @BeforeEach void setup() {
        jdbc=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("source.db")));
        repo=new ApiRepository(jdbc);archive=new ApiConfigArchive(repo,jdbc);
    }
    ApiSpec spec(Long id,Long group,String body,String assertions,ApiRequestOptions options) {
        return new ApiSpec(id,"fictional source","POST","https://example.invalid/request","{}",body,
                "fictional note","200","0",1000,false,true,group,assertions,options);
    }
    ApiScenario.Step step(String key,ApiSpec source,ApiSpec snapshot,long env,boolean cleanup,Boolean atEnd) {
        return new ApiScenario.Step(key,key,source==null?null:source.id(),env,"CONTINUE",cleanup,
                null,false,123L,null,snapshot,atEnd);
    }
    String exported(boolean secrets)throws Exception{return json.writeValueAsString(archive.export(secrets));}

    @Test void privateTemplatesAndInPlaceCleanupRoundtripWithoutFollowingChangedSource()throws Exception {
        var env=repo.createEnv("private scenario env");var group=repo.createCaseGroup("private scenario group",env.id());
        var source=repo.createCase(spec(null,group.id(),"{\"original\":true}","[]",null));
        var snapshot=spec(source.id(),group.id(),"{\"private\":12345678901234567890123456789012345678}",PRIVATE_ASSERT,null);
        var scene=repo.saveScenario(null,new ApiScenario(null,"private scenario",List.of(
                step("in-place",source,snapshot,env.id(),true,false),
                step("normal",source,source,env.id(),false,null),
                step("final",source,snapshot,env.id(),true,true))));
        repo.updateCase(source.id(),spec(source.id(),group.id(),"{\"changed\":true}","[]",null));
        var result=archive.commit(exported(true));
        var copied=repo.getScenario(result.scenarioIds().get(scene.id()));
        var first=copied.steps().getFirst();
        assertThat(first.cleanup()).isTrue();assertThat(first.cleanupAtEnd()).isFalse();
        assertThat(first.delayMs()).isEqualTo(123L);assertThat(first.caseId()).isEqualTo(result.caseIds().get(source.id()));
        assertThat(first.envId()).isEqualTo(result.environmentIds().get(env.id()));
        assertThat(first.caseSnapshot().id()).isEqualTo(first.caseId());
        assertThat(first.caseSnapshot().groupId()).isEqualTo(result.groupIds().get(group.id()));
        assertThat(first.caseSnapshot().asserts()).isEqualTo(PRIVATE_ASSERT);
        assertThat(first.caseSnapshot().body()).contains("12345678901234567890123456789012345678").doesNotContain("changed");
        assertThat(copied.steps().get(1).caseSnapshot().body()).isEqualTo("{\"original\":true}");
        assertThat(copied.steps().get(2).cleanupAtEnd()).isTrue();
        assertThat(repo.getCase(result.caseIds().get(source.id())).body()).isEqualTo("{\"changed\":true}");
        var reopened=new ApiRepository(jdbc).getScenario(copied.id());
        assertThat(reopened.steps()).isEqualTo(copied.steps());
    }

    @Test void deletedSourceAndGroupImportAsUnboundPrivateCopyRatherThanAnotherLocalCase()throws Exception {
        var group=repo.createCaseGroup("deleted group",1L);var source=repo.createCase(spec(null,group.id(),"{\"private\":true}",PRIVATE_ASSERT,null));
        var scene=repo.saveScenario(null,new ApiScenario(null,"orphan private copy",List.of(step("orphan",source,source,1L,false,null))));
        repo.deleteCase(source.id());repo.deleteCaseGroup(group.id());
        String content=exported(true);assertThat(archive.preview(content).valid()).isTrue();
        var targetJdbc=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("target.db")));
        var targetRepo=new ApiRepository(targetJdbc);var targetArchive=new ApiConfigArchive(targetRepo,targetJdbc);
        var unrelated=targetRepo.createCase(spec(null,null,"{\"unrelated\":true}","[]",null));
        assertThat(unrelated.id()).isEqualTo(source.id());
        var result=targetArchive.commit(content);var copied=targetRepo.getScenario(result.scenarioIds().get(scene.id())).steps().getFirst();
        assertThat(result.caseIds()).isEmpty();assertThat(copied.caseId()).isNull();
        assertThat(copied.caseSnapshot().id()).isNull();assertThat(copied.caseSnapshot().groupId()).isNull();
        assertThat(copied.caseSnapshot().body()).isEqualTo(source.body());
        assertThat(copied.caseSnapshot().asserts()).isEqualTo(PRIVATE_ASSERT);
        assertThat(copied.envId()).isEqualTo(result.environmentIds().get(1L));
        assertThat(targetRepo.getCase(unrelated.id()).body()).isEqualTo("{\"unrelated\":true}");
        assertThat(targetArchive.preview(json.writeValueAsString(targetArchive.export(true))).valid()).isTrue();
    }

    @Test void defaultShareScrubsNestedTemplateCredentialsAndHistoricalNotesWithoutMutatingSnapshot()throws Exception {
        String credential="FICTIONAL_SNAPSHOT_PASSWORD",note="FICTIONAL_SNAPSHOT_NOTE_LITERAL";
        var auth=new ApiRequestOptions.Auth("BASIC",null,"fictional-user",credential,null,null,null);
        var options=new ApiRequestOptions("JSON",null,auth,null);
        var snapshot=new ApiSpec(null,"private auth","POST","https://fictional-user:FICTIONAL_URI_SECRET@example.invalid/?access_token=FICTIONAL_QUERY_SECRET",
                "{\"Authorization\":\"Bearer FICTIONAL_HEADER_SECRET\"}","{\"echo\":\""+credential+"\",\"password\":\"FICTIONAL_BODY_SECRET\"}",
                note,"200","0",1000,false,true,null,PRIVATE_ASSERT,options);
        var source=repo.createCase(spec(null,null,"{}","[]",null));
        var scene=repo.saveScenario(null,new ApiScenario(null,"private auth scenario",List.of(step("auth",source,snapshot,1L,false,null))));
        String before=jdbc.queryForObject("SELECT definition FROM api_scenario WHERE id=?",String.class,scene.id());
        String safe=exported(false),privatePackage=exported(true);
        assertThat(safe).doesNotContain(credential,note,"FICTIONAL_URI_SECRET","FICTIONAL_QUERY_SECRET","FICTIONAL_HEADER_SECRET","FICTIONAL_BODY_SECRET");
        assertThat(privatePackage).contains(credential,note,"FICTIONAL_URI_SECRET","FICTIONAL_QUERY_SECRET");
        assertThat(jdbc.queryForObject("SELECT definition FROM api_scenario WHERE id=?",String.class,scene.id())).isEqualTo(before);
        assertThat(archive.preview(safe).valid()).isTrue();
    }

    @Test void fileReferenceWarningsIncludePrivateOnlyTemplate()throws Exception {
        String file="12345678-1234-1234-1234-123456789abc";
        var options=new ApiRequestOptions("BINARY",null,null,null,null,null,null,new ApiRequestOptions.FileBody(file,"fixture.bin","application/octet-stream"),null);
        var source=repo.createCase(spec(null,null,null,"[]",options));
        repo.saveScenario(null,new ApiScenario(null,"private file",List.of(step("file",source,source,1L,false,null))));
        repo.deleteCase(source.id());
        var bundle=archive.export(true);assertThat(bundle.warnings()).anyMatch(w->w.contains("fileId"));
        var preview=archive.preview(json.writeValueAsString(bundle));assertThat(preview.valid()).isTrue();
        assertThat(preview.warnings()).anyMatch(w->w.contains(file)&&w.contains("待补传"));
    }

    @Test void invalidPrivateAssertionsMissingEnvironmentAndOrderingAreRejectedBeforeImport()throws Exception {
        var source=repo.createCase(spec(null,null,"{}",PRIVATE_ASSERT,null));
        repo.saveScenario(null,new ApiScenario(null,"validated private",List.of(
                step("normal",source,source,1L,false,null),step("cleanup",source,source,1L,true,null))));
        var tree=json.readTree(exported(true));var first=(ObjectNode)tree.path("scenarios").get(0).path("steps").get(0);
        ((ObjectNode)first.path("caseSnapshot")).put("asserts","[broken");
        assertThat(archive.preview(tree.toString()).valid()).isFalse();
        tree=json.readTree(exported(true));first=(ObjectNode)tree.path("scenarios").get(0).path("steps").get(0);first.remove("envId");
        assertThat(archive.preview(tree.toString()).errors()).anyMatch(e->e.contains("固定环境"));
        tree=json.readTree(exported(true));first=(ObjectNode)tree.path("scenarios").get(0).path("steps").get(0);first.put("cleanup",true).put("cleanupAtEnd",true);
        var second=(ObjectNode)tree.path("scenarios").get(0).path("steps").get(1);second.put("cleanupAtEnd",false);
        String invalidOrder=tree.toString();assertThat(archive.preview(invalidOrder).errors()).anyMatch(e->e.contains("场景末尾"));
        int envCount=repo.listEnvs().size(),caseCount=repo.listCases().size();
        assertThatThrownBy(()->archive.commit(invalidOrder)).isInstanceOf(IllegalArgumentException.class);
        assertThat(repo.listEnvs()).hasSize(envCount);assertThat(repo.listCases()).hasSize(caseCount);
    }

    @Test void oldPackageWithoutSnapshotOrPlacementStillImportsWithDefaultTailCleanup()throws Exception {
        var source=repo.createCase(spec(null,null,"{}","[]",null));
        var scene=repo.saveScenario(null,new ApiScenario(null,"legacy scenario",List.of(step("cleanup",source,source,1L,true,null))));
        var tree=json.readTree(exported(true));var first=(ObjectNode)tree.path("scenarios").get(0).path("steps").get(0);
        first.remove(List.of("caseSnapshot","cleanupAtEnd","envId"));
        String old=tree.toString();assertThat(archive.preview(old).valid()).isTrue();
        var result=archive.commit(old);var copied=repo.getScenario(result.scenarioIds().get(scene.id())).steps().getFirst();
        assertThat(copied.cleanup()).isTrue();assertThat(copied.cleanupAtEnd()).isNull();assertThat(copied.isFinalCleanup()).isTrue();
        assertThat(copied.caseSnapshot()).isNotNull();assertThat(copied.envId()).isEqualTo(result.environmentIds().get(1L));
    }

    @Test void scenarioWriteFailureRollsBackImportedPrivateTemplatesAndAllNewConfiguration()throws Exception {
        var source=repo.createCase(spec(null,null,"{}",PRIVATE_ASSERT,null));
        repo.saveScenario(null,new ApiScenario(null,"rollback scenario",List.of(step("normal",source,source,1L,false,null))));
        String content=exported(true);int envs=repo.listEnvs().size(),groups=repo.listCaseGroups().size(),cases=repo.listCases().size(),scenes=repo.listScenarios().size();
        jdbc.execute("CREATE TRIGGER deny_scenario_copy BEFORE INSERT ON api_scenario BEGIN SELECT RAISE(ABORT,'fictional scenario failure'); END");
        assertThatThrownBy(()->archive.commit(content)).isInstanceOf(RuntimeException.class);
        assertThat(repo.listEnvs()).hasSize(envs);assertThat(repo.listCaseGroups()).hasSize(groups);
        assertThat(repo.listCases()).hasSize(cases);assertThat(repo.listScenarios()).hasSize(scenes);
    }
}
