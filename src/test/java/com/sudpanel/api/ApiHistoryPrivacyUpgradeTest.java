package com.sudpanel.api;

import static org.assertj.core.api.Assertions.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/** Old cached projections must not leak through summaries or break masked-statistics deep links. */
class ApiHistoryPrivacyUpgradeTest {
    @TempDir Path dir;
    JdbcTemplate jdbc; ApiRepository repo; ApiHistoryRepository history;
    final ObjectMapper json=new ObjectMapper();
    @BeforeEach void setup() {
        jdbc=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("history.db")));
        repo=new ApiRepository(jdbc);history=new ApiHistoryRepository(jdbc,repo);
    }
    ApiExec legacy(long batch,String value) throws Exception {
        String headers="HTTP 200\nSet-Cookie: first=OLDER_COOKIE; Expires=Wed, 21 Oct 2030 07:28:00 GMT, second="+value+"; Path=/\n";
        var stale=Map.of("safeDisplay",Map.of("caseName",value,"respCode",value,"reason","failed "+value),"envId",1,"envName",value);
        return repo.insertExec(new ApiExec(null,batch,1L,value,1,1,"GET","http://127.0.0.1",200,value,null,"FAIL","failed "+value,1L,
                "NEVER_SUMMARY_BODY",headers,"GET http://127.0.0.1\n\n请求体（原样）：\nNEVER_SUMMARY_REQUEST",null,null,"2026-11-02T00:00:00Z",
                "[{\"ok\":false,\"path\":\""+value+"\",\"op\":\"equals\"}]",json.writeValueAsString(stale)));
    }
    ApiHistoryRepository.Query query(long batch,Long cursor,int limit,String dimension,String key) {
        return new ApiHistoryRepository.Query(cursor,limit,null,null,null,null,null,batch,null,null,null,dimension,key);
    }
    @Test void oldCachedNamesCodesReasonsAndAssertionPathsAreMaskedWithoutRewritingHistory() throws Exception {
        var batch=repo.createBatch("old","ONCE",List.of(1L),0,1);var row=legacy(batch.id(),"SECOND_COOKIE_VALUE");
        String before=jdbc.queryForObject("SELECT metadata FROM api_exec WHERE id=?",String.class,row.id());
        var stats=history.stats(batch.id());
        assertThat(json.writeValueAsString(stats)).doesNotContain("SECOND_COOKIE_VALUE","OLDER_COOKIE");
        assertThat(stats.reasons().getFirst().reason()).isEqualTo("failed ***");
        assertThat(stats.businessCodes().getFirst().reason()).isEqualTo("***");
        for(var entry:Map.of("REASON","failed ***","BUSINESS_CODE","***","ASSERTION","*** [equals]").entrySet()){
            var page=history.history(query(batch.id(),null,10,entry.getKey(),entry.getValue()));
            assertThat(page.items()).extracting(ApiExec::id).containsExactly(row.id());
            assertThat(json.writeValueAsString(page)).doesNotContain("SECOND_COOKIE_VALUE","OLDER_COOKIE","NEVER_SUMMARY");
            assertThat(page.items().getFirst().assertsResult()).isNull();
        }
        assertThat(jdbc.queryForObject("SELECT metadata FROM api_exec WHERE id=?",String.class,row.id())).isEqualTo(before);
    }
    @Test void maskedGroupingPaginatesAcrossUnmatchedBlocksAndMergesDifferentSecrets() throws Exception {
        var batch=repo.createBatch("many","ONCE",List.of(1L),0,1);var first=legacy(batch.id(),"FIRST_MARKER");
        for(int n=0;n<300;n++)repo.insertExec(new ApiExec(null,batch.id(),2L,"plain",1,n,"GET","http://127.0.0.1",200,"100",null,"FAIL","unrelated",1L,null,null,null,null,null,"2026-11-02T00:00:00Z","[]","{}"));
        var second=legacy(batch.id(),"SECOND_MARKER");
        var page1=history.history(query(batch.id(),null,1,"REASON","failed ***"));
        assertThat(page1.items()).extracting(ApiExec::id).containsExactly(second.id());assertThat(page1.nextBeforeId()).isEqualTo(second.id());
        var page2=history.history(query(batch.id(),page1.nextBeforeId(),1,"REASON","failed ***"));
        assertThat(page2.items()).extracting(ApiExec::id).containsExactly(first.id());assertThat(page2.nextBeforeId()).isNull();
        assertThat(history.stats(batch.id()).reasons()).anySatisfy(r->{assertThat(r.reason()).isEqualTo("failed ***");assertThat(r.count()).isEqualTo(2);});
    }
    @Test void unreadableSecretInventoryFailsClosedForStatisticsAndSummaries() throws Exception {
        var batch=repo.createBatch("damaged inventory","ONCE",List.of(1L),0,1);var row=legacy(batch.id(),"SECOND_MARKER");
        jdbc.update("UPDATE api_exec SET metadata=? WHERE id=?","{\"secretMask\":{\"id\":\"invalid\",\"sealed\":\"broken\"}}",row.id());
        assertThatThrownBy(()->history.stats(batch.id())).hasMessageContaining("敏感标记不可读取");
        assertThatThrownBy(()->history.history(query(batch.id(),null,10,null,null))).hasMessageContaining("敏感标记不可读取");
    }
}
