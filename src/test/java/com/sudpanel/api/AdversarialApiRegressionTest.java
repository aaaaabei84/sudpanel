package com.sudpanel.api;

import static org.assertj.core.api.Assertions.*;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpServer;
import com.sudpanel.web.ApiTestController;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

class AdversarialApiRegressionTest {
    @TempDir Path dir;
    JdbcTemplate jdbc; ApiRepository repo; ApiRunner runner; HttpServer server;
    String body="{\"ret_code\":100500}";
    @BeforeEach void setup() throws Exception {
        jdbc=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("test.db")));
        repo=new ApiRepository(jdbc); runner=new ApiRunner(repo,new CodeDictionary(repo),"");
        server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        server.createContext("/",x->{byte[] bytes=body.getBytes(StandardCharsets.UTF_8);x.getResponseHeaders().add("Set-Cookie","first=FIRST_COOKIE; Path=/");x.getResponseHeaders().add("Set-Cookie","second=SECOND_COOKIE; Path=/");x.sendResponseHeaders(200,bytes.length);x.getResponseBody().write(bytes);x.close();});server.start();
    }
    @AfterEach void close(){server.stop(0);}
    ApiSpec spec(String expect, List<ApiExtractor> extractors) {
        return new ApiSpec(null,"fixture","GET","http://127.0.0.1:"+server.getAddress().getPort(),null,null,null,"200",expect,2000,false,true,null,null,
                new ApiRequestOptions("JSON",List.of(),null,extractors));
    }
    @Test void missingBusinessExpectationCannotTurnKnownFailureGreen() {
        for(String expect : Arrays.asList(null,"")) {
            var e=runner.execute(spec(expect,List.of()),Map.of(),null,1,1);
            assertThat(e.verdict()).isEqualTo("FAIL");assertThat(e.reason()).contains("未核验");
        }
        var allowed=runner.execute(spec("0,100500",List.of()),Map.of(),null,1,1);
        assertThat(allowed.verdict()).isEqualTo("PASS");
    }
    @Test void httpOnlyResultExplicitlySaysBusinessWasNotVerified() {
        body="ok"; var e=runner.execute(spec(null,List.of()),Map.of(),null,1,1);
        assertThat(e.reason()).contains("仅HTTP", "业务结果未核验");
    }
    @Test void optionalExtractionFailureIsVisibleButDoesNotFailValidBusiness() {
        body="{\"ret_code\":0}";
        var rule=List.of(new ApiExtractor("missing","JSON","$.missing",false));
        var e=runner.execute(spec("0",rule),new HashMap<>(),null,1,1);
        assertThat(e.verdict()).isEqualTo("PASS"); assertThat(e.reason()).contains("非必填", "missing");
    }
    ApiExec execution(Long batch, String verdict, String header, String meta) {
        return new ApiExec(null,batch,1L,"SECRET_MARKER",1,1,"GET","http://127.0.0.1",200,"SECRET_MARKER","SECRET_MARKER",verdict,
                "SECRET_MARKER",1L,"{}",header,null,null,null,"2026-11-02T00:00:00Z","[]",meta);
    }
    @Test void partialJUnitAlwaysCarriesBatchErrorEvenWhenAllSavedExecutionsPass() throws Exception {
        var batch=repo.createBatch("incomplete","ONCE",List.of(1L,2L,3L),0,1);
        repo.insertExec(execution(batch.id(),"PASS",null,"{}"));repo.finishBatch(batch.id(),"INTERRUPTED");
        String xml=new ApiHistoryRepository(jdbc,repo).exportJunit(batch.id(),false);
        var document=javax.xml.parsers.DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(new java.io.ByteArrayInputStream(xml.getBytes(StandardCharsets.UTF_8)));
        var suite=(org.w3c.dom.Element)document.getElementsByTagName("testsuite").item(0);
        assertThat(suite.getAttribute("errors")).isEqualTo("1");assertThat(suite.getAttribute("tests")).isEqualTo("2");assertThat(xml).contains("INCOMPLETE_BATCH","INTERRUPTED");
    }
    @Test void terminalWriteFailureIsNotReportedAsAnActiveWorkerAndCanRecover() {
        var batch=repo.createBatch("finalization","ONCE",List.of(1L),0,1);
        jdbc.execute("CREATE TRIGGER reject_terminal BEFORE UPDATE OF status ON api_batch BEGIN SELECT RAISE(ABORT,'fixture'); END");
        assertThatThrownBy(()->repo.finishBatch(batch.id(),"DONE")).isInstanceOf(org.springframework.dao.DataAccessException.class);
        assertThat(repo.getBatch(batch.id()).status()).isEqualTo("FAILED");assertThat(repo.listActiveBatches()).isEmpty();assertThat(repo.terminalPersistenceFailed(batch.id())).isTrue();
        jdbc.execute("DROP TRIGGER reject_terminal");assertThat(repo.getBatch(batch.id()).status()).isEqualTo("FAILED");assertThat(repo.terminalPersistenceFailed(batch.id())).isFalse();
        assertThat(jdbc.queryForObject("SELECT status FROM api_batch WHERE id=?",String.class,batch.id())).isEqualTo("FAILED");
    }
    @Test void allCookiesIncludingLegacyCombinedHeadersAreMaskedAcrossDefaultOutlets() throws Exception {
        for(String headers : List.of("HTTP 200\nSet-Cookie: first=FIRST_COOKIE; Path=/\nSet-Cookie: second=SECOND_COOKIE; Path=/\n",
                "HTTP 200\nSet-Cookie: first=FIRST_COOKIE; Expires=Wed, 21 Oct 2030 07:28:00 GMT, second=SECOND_COOKIE; Path=/\n")) {
            var raw=execution(null,"FAIL",headers,"{}");
            var attached=ApiPrivacy.attach(raw,Set.of("SECRET_MARKER"),jdbc);
            var safe=new ObjectMapper().readTree(attached.metadata()).path("safeDisplay").toString();
            assertThat(safe).doesNotContain("FIRST_COOKIE","SECOND_COOKIE","SECRET_MARKER");
            assertThat(ApiPrivacy.compare(attached,execution(null,"FAIL","HTTP 200\n", "{}"),List.of(),jdbc,false).toString()).doesNotContain("SECOND_COOKIE","FIRST_COOKIE");
        }
        var batch=repo.createBatch("privacy","ONCE",List.of(1L),0,1);
        repo.insertExec(ApiPrivacy.attach(execution(batch.id(),"FAIL",null,"{}"),Set.of("SECRET_MARKER"),jdbc));
        assertThat(new String(new ApiTestController(repo,runner).exportBatch(batch.id()).getBody(),StandardCharsets.UTF_8)).doesNotContain("SECRET_MARKER");
        assertThat(new ObjectMapper().writeValueAsString(new ApiHistoryRepository(jdbc,repo).stats(batch.id()))).doesNotContain("SECRET_MARKER");
    }    @Test void multipartFinalBodyAcceptsExactLimitAndRejectsNextByte() {
        var store=org.mockito.Mockito.mock(ApiFileStore.class);
        var mapper=new ObjectMapper();
        java.util.function.Function<String,ApiRequestOptions> options=value -> mapper.convertValue(Map.of("bodyType","MULTIPART","parts",List.of(Map.of("type","TEXT","name","x","value",value))),ApiRequestOptions.class);
        int overhead;
        try(var baseline=ApiFileBody.encode(options.apply(""),store,java.util.function.UnaryOperator.identity())){overhead=baseline.bytes().length;}
        for(int delta : new int[]{-1,0,1}) {
            String value="x".repeat((int)ApiFileStore.BODY_LIMIT-overhead+delta);
            if(delta>0)assertThatThrownBy(()->ApiFileBody.encode(options.apply(value),store,java.util.function.UnaryOperator.identity())).hasMessageContaining("64MiB");
            else try(var encoded=ApiFileBody.encode(options.apply(value),store,java.util.function.UnaryOperator.identity())){assertThat(encoded.bytes().length).isEqualTo(ApiFileStore.BODY_LIMIT+delta);}
        }
    }

}
