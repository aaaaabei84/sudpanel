package com.sudpanel.visibility;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;
import com.fasterxml.jackson.databind.*;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.backup.MaintenanceActivity;
import com.sudpanel.config.AppProperties;
import java.awt.image.BufferedImage;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;

/** Lifecycle probes drive the actual native-page adapter with fake ADB, local PNG and SQLite only. */
class VisibilityLifecycleTest {
    @TempDir Path directory;
    final ObjectMapper json=new ObjectMapper();
    final AdbClient adb=mock(AdbClient.class);
    final List<VisibilityService> services=new ArrayList<>();
    FakeDevice phone;JdbcTemplate jdbc;AppProperties properties;ObjectProvider<MaintenanceActivity> activity;
    Path root(){return directory.resolve("data/screenshots/ui-visibility");}
    VisibilityDevice.Profile profile(){return new VisibilityDevice.Profile("fixture game","fixture entry","example.fixture","fixture-device",640,900,
            Map.of("exit",new VisibilityDevice.Point(20,20),"debug",new VisibilityDevice.Point(40,20),"join",new VisibilityDevice.Point(60,20),
                   "ready",new VisibilityDevice.Point(80,20),"settings",new VisibilityDevice.Point(100,20)),0xffff00,3,null,new VisibilityDevice.NativeControls("fixture_board","fixture_exit"));}
    @BeforeEach @SuppressWarnings("unchecked") void setup() throws Exception {
        Files.createDirectories(directory.resolve("data"));Files.createDirectories(directory.resolve("config"));
        Files.writeString(directory.resolve("config/ui-visibility.json"),json.writeValueAsString(profile()));
        jdbc=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+directory.resolve("data/fixture.db")));
        jdbc.execute("CREATE TABLE walkthrough_run(id INTEGER PRIMARY KEY,status TEXT)");
        properties=mock(AppProperties.class);when(properties.dbPath()).thenReturn(directory.resolve("data/fixture.db").toString());when(properties.resourceIdFile()).thenReturn(directory.resolve("config/resource-ids.properties").toString());
        activity=mock(ObjectProvider.class);phone=new FakeDevice();
        when(adb.raw(anyList())).thenAnswer(c->phone.raw(c.getArgument(0)));
        doAnswer(c->{phone.tap(c.getArgument(1),c.getArgument(2));return null;}).when(adb).tap(anyString(),anyInt(),anyInt());
        when(adb.screencap(anyString(),anyString())).thenAnswer(c->{Path p=Path.of(c.getArgument(1,String.class));Files.createDirectories(p.getParent());return ImageIO.write(new BufferedImage(640,900,BufferedImage.TYPE_INT_RGB),"png",p.toFile());});
    }
    VisibilityService service(){var s=new VisibilityService(adb,json,properties,activity,jdbc);services.add(s);return s;}
    @AfterEach void cleanup(){if(phone.gate!=null)phone.gate.release.countDown();services.forEach(VisibilityService::shutdown);}
    String start(VisibilityService service){return service.start(new VisibilityService.Start("fixture-device",List.of("join"))).path("id").asText();}
    JsonNode settled(VisibilityService s,String id) throws Exception {
        long until=System.nanoTime()+TimeUnit.SECONDS.toNanos(25);
        while(s.hasExecutionOwner()&&System.nanoTime()<until)Thread.sleep(20);
        assertThat(s.hasExecutionOwner()).as("worker must release ownership after cleanup").isFalse();return s.get(id);
    }
    JsonNode stored(String id) throws Exception{return json.readTree(Files.readString(root().resolve(id).resolve("run.json")));}
    JsonNode configurationOperation(JsonNode run,String phase){
        for(JsonNode operation:run.path("configurationOperations"))if(phase.equals(operation.path("phase").asText()))return operation;
        throw new AssertionError("missing configuration operation: "+phase);
    }
    @Test void multipleGamesVisitEachConfiguredRoundBeforeChangingSettings() throws Exception {
        var service=service();
        var scenes=mock(VisibilityScenes.class);
        org.springframework.test.util.ReflectionTestUtils.setField(service,"scenes",scenes);
        when(scenes.freezeTogether(any())).thenAnswer(call->call.<java.util.function.Supplier<?>>getArgument(0).get());
        when(scenes.game(11)).thenReturn(new VisibilityScenes.Game(11,"fixture entry","A","","","",null,null,null,""));
        when(scenes.game(22)).thenReturn(new VisibilityScenes.Game(22,"other entry","B","","","",null,null,null,""));
        var input=new VisibilityService.Start("fixture-device",List.of("join"),null,null,null,List.of(22L,11L));
        var id=service.start(input).path("id").asText();
        var done=settled(service,id);
        assertThat(done.path("status").asText()).as(done.path("notice").asText()).isEqualTo("COMPLETED");
        assertThat(phone.visits).containsExactly("other entry","fixture entry","other entry","fixture entry",
                "other entry","fixture entry","other entry","fixture entry");
        assertThat(phone.configurationOpensAtEntry).containsExactly(1,1,2,2,3,3,3,3);
        assertThat(done.path("results")).hasSize(2);
        for(var row:done.path("results")){
            long game=row.path("gameId").asLong();String title=game==22?"other entry":"fixture entry";
            assertThat(row.path("id").asText()).isEqualTo("g"+game+"-join");
            for(var variant:List.of("baseline","hidden")){
                var evidence=row.path(variant);assertThat(evidence.path("configStatus").asText()).isEqualTo("MATCH");
                var raw=json.readTree(Files.readAllBytes(service.file(id,evidence.path("configFile").asText())));
                assertThat(raw.path("gameMarker").asText()).isEqualTo(title);
                assertThat(raw.path("ui").path("join_btn").path("hide").asBoolean()).isEqualTo(variant.equals("hidden"));
            }
            assertThat(Files.readString(service.file(id,"g"+game+"-restored-config.json")))
                    .isEqualTo(Files.readString(service.file(id,"g"+game+"-original-config.json")));
        }
        var updated=service.review(id,new VisibilityService.Review("g22-join","PASS","B",done.path("revision").asLong()));
        assertThat(updated.path("results").get(0).path("verdict").asText()).isEqualTo("PASS");
        assertThat(updated.path("results").get(1).path("verdict").asText()).isEqualTo("PENDING");
        assertThat(phone.actual.get("join_btn")).isTrue();
    }

    @Test void soundOpensMenuBeforeBothEvidenceScreenshots()throws Exception{
        var captured=new ArrayList<String>();
        doAnswer(c->{
            Path p=Path.of(c.getArgument(1,String.class));String name=p.getFileName().toString();
            if(Set.of("setting-baseline.png","setting-hidden.png").contains(name)){assertThat(phone.menuOpen).isTrue();captured.add(name);}
            if(Set.of("setting-baseline-lobby.png","setting-hidden-lobby.png").contains(name))assertThat(phone.menuOpen).isFalse();
            Files.createDirectories(p.getParent());return ImageIO.write(new BufferedImage(640,900,BufferedImage.TYPE_INT_RGB),"png",p.toFile());
        }).when(adb).screencap(anyString(),anyString());
        var s=service();String id=s.start(new VisibilityService.Start("fixture-device",List.of("setting"))).path("id").asText();
        var done=settled(s,id);assertThat(done.path("status").asText()).isEqualTo("COMPLETED");
        assertThat(captured).containsExactly("setting-baseline.png","setting-hidden.png");assertThat(phone.menuTaps).isEqualTo(2);
        assertThat(done.path("results").get(0).path("baseline").path("sceneVerified").asBoolean()).isFalse();
        assertThat(VisibilityEvidence.CASES.stream().filter(c->c.id().equals("gameSetting")).findFirst().orElseThrow().scene()).isEqualTo("PLAYING_SETTINGS");
    }
    @Test void startsFromRecognizedLobbyAndWaitsForListAfterExit() throws Exception {
        phone.page="GAME";phone.delayedExitDumps=1;
        var s=service();String id=start(s);var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("COMPLETED");
        assertThat(phone.page).isEqualTo("LIST");
        assertThat(phone.actual.get("join_btn")).isTrue();
    }
    @Test void activeGameDoesNotNeedAnIdleHierarchyBeforeExiting() throws Exception {
        phone.failGameDump=true;
        var s=service();String id=start(s);var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("COMPLETED");
        assertThat(phone.page).isEqualTo("LIST");
    }
    @Test void unknownInitialPageDoesNotGuessAnExitCoordinate() throws Exception {
        phone.page="UNKNOWN";var s=service();String id=start(s);var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("FAILED");
        assertThat(done.path("notice").asText()).contains("未识别");
        verify(adb,never()).tap(anyString(),anyInt(),anyInt());
    }
    @Test void deadlineStopsFurtherSamplingButStillRestoresCommittedConfiguration() throws Exception {
        phone.gate=new Gate("FIRST_COMMIT");var s=service();
        var deadline=java.time.Instant.now().plusSeconds(4);
        String id=s.start(new VisibilityService.Start("fixture-device",List.of("join"),null,null,deadline)).path("id").asText();
        phone.gate.await();assertThat(phone.actual.get("join_btn")).isFalse();
        long remaining=java.time.Duration.between(java.time.Instant.now(),deadline).toMillis();
        if(remaining>0)Thread.sleep(remaining+60);
        phone.gate.release.countDown();var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("STOPPED");
        assertThat(done.path("restoration").asText()).isEqualTo("RESTORED");
        assertThat(done.path("notice").asText()).contains("截止");
        assertThat(phone.actual.get("join_btn")).isTrue();assertThat(phone.page).isEqualTo("LIST");
    }
    @Test void cancelBeforeReadingOriginalSettingsNeedsNoRestoreAndNoWrites() throws Exception {
        phone.gate=new Gate("INITIAL_DUMP");var s=service();String id=start(s);phone.gate.await();
        s.stop(id);phone.gate.release.countDown();var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("STOPPED");assertThat(done.path("restoration").asText()).isEqualTo("NOT_NEEDED");
        assertThat(phone.configurationChanges).isZero();assertThat(phone.commits).isZero();assertThat(phone.actual.get("join_btn")).isTrue();
        assertThat(stored(id).path("status").asText()).isEqualTo("STOPPED");
    }
    @Test void cancelAfterCommittedChangeRestoresOriginalAndIntentPrecedesClick() throws Exception {
        phone.gate=new Gate("FIRST_COMMIT");var s=service();String id=start(s);phone.gate.await();
        assertThat(phone.actual.get("join_btn")).isFalse();assertThat(phone.intentBeforeFirstChange).isTrue();
        assertThat(stored(id).path("restoration").asText()).isEqualTo("PENDING");
        s.stop(id);phone.gate.release.countDown();var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("STOPPED");assertThat(done.path("restoration").asText()).isEqualTo("RESTORED");
        assertThat(phone.actual.get("join_btn")).isTrue();assertThat(phone.commits).isEqualTo(2);
        assertThat(configurationOperation(done,"finally-restore").path("requestedFields").asInt()).isEqualTo(VisibilityEvidence.FIELDS.size());
        assertThat(json.readTree(Files.readString(root().resolve(id).resolve("restored-config.json")))).isEqualTo(stored(id).path("originalConfig"));
    }
    @Test void failedCancelRestorationPersistsAndExplicitRecoveryDoesNotResumeCases() throws Exception {
        phone.gate=new Gate("FIRST_COMMIT");var s=service();String id=start(s);phone.gate.await();phone.rejectRestoration=true;
        s.stop(id);phone.gate.release.countDown();var failed=settled(s,id);
        assertThat(failed.path("status").asText()).isEqualTo("RESTORE_FAILED");assertThat(stored(id).path("restoration").asText()).isEqualTo("FAILED");
        assertThat(stored(id).path("originalSettings").path("join_btn").asBoolean()).isTrue();
        assertThatThrownBy(()->start(s)).hasMessageContaining("恢复");
        s.shutdown();clearInvocations(adb);var restarted=service();verifyNoInteractions(adb);
        assertThat(restarted.get(id).path("restoration").asText()).isEqualTo("FAILED");
        phone.rejectRestoration=false;phone.page="LIST";int before=phone.entries;
        restarted.restore(id);var restored=settled(restarted,id);
        assertThat(restored.path("restoration").asText()).isEqualTo("RESTORED");assertThat(restored.path("status").asText()).isEqualTo("STOPPED");
        assertThat(phone.actual.get("join_btn")).isTrue();assertThat(phone.entries).isEqualTo(before+1);
        assertThat(restored.path("results").get(0).path("hidden").isNull()).isTrue();
    }
    @Test void fullSingleGroupRetainsBothEvidenceFilesAndWaitsForHumanVerdict() throws Exception {
        var s=service();String id=start(s);var done=settled(s,id);var row=done.path("results").get(0);
        assertThat(done.path("status").asText()).isEqualTo("COMPLETED");assertThat(done.path("restoration").asText()).isEqualTo("RESTORED");
        assertThat(row.path("status").asText()).isEqualTo("CAPTURED");assertThat(row.path("verdict").asText()).isEqualTo("PENDING");
        for(String variant:List.of("baseline","hidden")){
            assertThat(row.path(variant).path("configStatus").asText()).isEqualTo("MATCH");
            assertThat(ImageIO.read(s.file(id,"join-"+variant+".png").toFile())).isNotNull();
            assertThat(Files.readString(s.file(id,"join-"+variant+".log"))).contains("onGetGameCfg");
        }
        assertThat(phone.actual.get("join_btn")).isTrue();assertThat(phone.page).isEqualTo("LIST");
    }
    @Test void unchangedBaselineSkipsNativeConfigurationButCapturesFreshCompleteLog() throws Exception {
        phone.actual.replaceAll((field,value)->false);var s=service();String id=start(s);var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("COMPLETED");
        // Four entries: original evidence, visible baseline, hidden variant, restoration evidence.
        assertThat(phone.configurationOpensAtEntry).containsExactly(1,1,2,3);
        assertThat(configurationOperation(done,"original").path("requestedFields").asInt()).isEqualTo(6);
        var baseline=configurationOperation(done,"join-baseline");assertThat(baseline.path("requestedFields").asInt()).isZero();
        assertThat(baseline.path("commands").asLong()).isZero();assertThat(baseline.path("dumps").asLong()).isZero();
        var evidence=done.path("results").get(0).path("baseline");
        assertThat(evidence.path("configStatus").asText()).isEqualTo("MATCH");
        assertThat(phone.logReadsByEntry.getOrDefault(2,0)).isGreaterThanOrEqualTo(2);
        assertThat(json.readTree(Files.readString(s.file(id,"join-baseline.json"))).path("ui").size()).isEqualTo(6);
    }
    @Test void groupDeltaTouchesOnlyItsSwitchAndStillChecksUnrelatedHiddenConfiguration() throws Exception {
        phone.actual.replaceAll((field,value)->false);phone.corruptHiddenVolume=true;var s=service();
        String id=s.start(new VisibilityService.Start("fixture-device",List.of("setting"))).path("id").asText();var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("COMPLETED");
        assertThat(phone.changedFields).containsExactly("lobby_setting_btn","lobby_setting_btn");
        assertThat(configurationOperation(done,"setting-hidden").path("requestedFields").asInt()).isEqualTo(1);
        var hidden=done.path("results").get(0).path("hidden");
        assertThat(hidden.path("actual").path("lobby_setting_btn").asBoolean()).isTrue();
        assertThat(hidden.path("configStatus").asText()).isEqualTo("MISMATCH");
        assertThat(hidden.path("issues").toString()).contains("目标字段之外");
        assertThat(done.path("results").get(0).path("verdict").asText()).isEqualTo("PENDING");
        assertThat(json.readTree(Files.readString(s.file(id,"setting-hidden.json"))).path("volume").asInt()).isEqualTo(99);
    }
    @Test void cancellationDuringUncommittedChangeStillPerformsFullRestoration() throws Exception {
        phone.gate=new Gate("FIRST_CHANGE");var s=service();String id=start(s);phone.gate.await();
        assertThat(phone.configurationChanges).isEqualTo(1);assertThat(phone.commits).isZero();assertThat(phone.intentBeforeFirstChange).isTrue();
        s.stop(id);phone.gate.release.countDown();var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("STOPPED");assertThat(done.path("restoration").asText()).isEqualTo("RESTORED");
        assertThat(configurationOperation(done,"join-baseline").path("completed").asBoolean()).isFalse();
        var restoration=configurationOperation(done,"finally-restore");assertThat(restoration.path("requestedFields").asInt()).isEqualTo(6);
        assertThat(restoration.path("completed").asBoolean()).isTrue();assertThat(phone.configurationOpens).isEqualTo(3);
        assertThat(phone.actual.get("join_btn")).isTrue();assertThat(phone.commits).isZero();
    }
    @Test void unverifiedCommittedChangeCannotUseOldCacheToSkipFullRecovery() throws Exception {
        phone.actual.replaceAll((field,value)->false);phone.failLogEntry=3;phone.disturbAfterCommitField="ready_btn";
        var s=service();String id=start(s);var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("FAILED");assertThat(done.path("restoration").asText()).isEqualTo("RESTORED");
        assertThat(done.path("notice").asText()).contains("fixture unverified config log failed");
        var restoration=configurationOperation(done,"finally-restore");assertThat(restoration.path("requestedFields").asInt()).isEqualTo(6);
        assertThat(restoration.path("completed").asBoolean()).isTrue();
        assertThat(phone.changedFields).containsExactly("join_btn","join_btn","ready_btn");
        assertThat(phone.actual.values()).containsOnly(false);assertThat(phone.intentBeforeFirstChange).isTrue();
        assertThat(done.path("results").get(0).path("hidden").isNull()).isTrue();
        assertThat(json.readTree(Files.readString(root().resolve(id).resolve("restored-config.json")))).isEqualTo(stored(id).path("originalConfig"));
    }
    @Test void firstWriteDuringRestorationStillPersistsIntentAfterObservedDrift() throws Exception {
        phone.actual.replaceAll((field,value)->false);phone.driftOnEntry=2;var s=service();String id=start(s);var done=settled(s,id);
        assertThat(done.path("status").asText()).isEqualTo("COMPLETED");
        assertThat(configurationOperation(done,"join-baseline").path("requestedFields").asInt()).isZero();
        assertThat(configurationOperation(done,"join-hidden").path("requestedFields").asInt()).isZero();
        assertThat(configurationOperation(done,"join-restore").path("requestedFields").asInt()).isEqualTo(1);
        assertThat(phone.changedFields).containsExactly("join_btn");assertThat(phone.actual.values()).containsOnly(false);
        assertThat(phone.intentBeforeFirstChange).as("a first write in restoration also needs durable recovery intent").isTrue();
    }
    @Test void absentOriginalFullConfigurationCannotStartRestorationClicks() throws Exception {
        String id=seedRestoreRecord(false,false);var s=service();Throwable rejected=catchThrowable(()->s.restore(id));
        if(rejected==null)settled(s,id);
        assertThat(phone.configurationChanges).as("missing full original evidence must be rejected before modifying settings").isZero();
        assertThat(rejected).isInstanceOf(IllegalStateException.class);verifyNoInteractions(adb);
    }
    @Test void conflictingOriginalSettingsAndConfigurationCannotStartRestorationClicks() throws Exception {
        String id=seedRestoreRecord(true,true);var s=service();Throwable rejected=catchThrowable(()->s.restore(id));
        if(rejected==null)settled(s,id);
        assertThat(phone.configurationChanges).as("contradictory restoration sources must not produce guessed settings").isZero();
        assertThat(rejected).isInstanceOf(IllegalStateException.class);verifyNoInteractions(adb);
    }
    String seedRestoreRecord(boolean fullConfig,boolean conflict) throws Exception {
        String id=UUID.randomUUID().toString();ObjectNode n=json.createObjectNode();n.put("id",id);n.put("revision",2);n.put("status","INTERRUPTED");n.put("restoration","PENDING");n.put("startedAt","2026-11-02T00:00:00Z");n.put("stage","fixture");n.put("notice","");n.set("profile",json.valueToTree(profile()));
        n.set("originalSettings",json.valueToTree(phone.actual));if(fullConfig){var original=phone.config();if(conflict)((ObjectNode)original.path("ui").path("join_btn")).put("hide",false);n.set("originalConfig",original);}
        n.putArray("results");Path p=root().resolve(id);Files.createDirectories(p);Files.writeString(p.resolve("run.json"),json.writeValueAsString(n));
        // The interrupted candidate changed the device; recovery must not guess without the saved full original.
        phone.actual.put("join_btn",false);return id;
    }
    static final class Gate {
        final String event;final CountDownLatch entered=new CountDownLatch(1),release=new CountDownLatch(1);final AtomicBoolean used=new AtomicBoolean();
        Gate(String event){this.event=event;}
        void hit(String name)throws Exception{if(event.equals(name)&&used.compareAndSet(false,true)){entered.countDown();if(!release.await(10,TimeUnit.SECONDS))throw new IllegalStateException("fixture gate timed out");}}
        void await()throws Exception{assertThat(entered.await(10,TimeUnit.SECONDS)).as(event).isTrue();}
    }
    final class FakeDevice {
        final Map<String,Boolean> actual=new LinkedHashMap<>();Map<String,Boolean> draft;String page="LIST";long tick=100;
        boolean menuOpen;int menuTaps;String entryLogs="";Gate gate;volatile boolean rejectRestoration;volatile int commits,entries,configurationChanges,configurationOpens;volatile boolean intentBeforeFirstChange;
        final List<Integer> configurationOpensAtEntry=new ArrayList<>();final List<String> changedFields=new ArrayList<>();final Map<Integer,Integer> logReadsByEntry=new HashMap<>();
        int delayedExitDumps;boolean failGameDump,corruptHiddenVolume,failedLogOnce;int failLogEntry,driftOnEntry;String disturbAfterCommitField;
        FakeDevice(){VisibilityEvidence.FIELDS.forEach(f->actual.put(f,false));actual.put("join_btn",true);}
        String currentGame="fixture entry";final List<String> visits=new ArrayList<>();
        ObjectNode config(){var n=json.createObjectNode();n.put("gameMarker",currentGame);n.put("volume",100);ObjectNode ui=n.putObject("ui");actual.forEach((k,v)->ui.putObject(k).put("hide",v).put("custom",false));return n;}
        AdbClient.ExecResult raw(List<String> args)throws Exception {
            String joined=String.join(" ",args),out="";
            if(joined.contains("date +%s.%N")){tick++;out=tick+".000000\n"+tick+".000000 0.000000\nfixture-boot\n";}
            else if(args.contains("pidof"))out="11\n";
            else if(args.contains("logcat")){logReadsByEntry.merge(entries,1,Integer::sum);if(entries==failLogEntry&&!failedLogOnce){failedLogOnce=true;throw new IllegalStateException("fixture unverified config log failed");}out=entryLogs;}
            else if(args.contains("dumpsys"))out="mCurrentFocus=Window{a u0 example.fixture/.Main}";
            else if(joined.contains("uiautomator dump")&&joined.contains("cat")&&joined.contains("sudpanel-visibility.xml")){if(gate!=null)gate.hit("INITIAL_DUMP");if(failGameDump&&page.equals("GAME"))return new AdbClient.ExecResult(1,"","could not get idle state");out=xml();}
            return new AdbClient.ExecResult(0,out,"");
        }
        void tap(int x,int y)throws Exception {
            if(page.equals("LIST")){
                if(x==100&&y==40){page="CONFIG";configurationOpens++;draft=new LinkedHashMap<>(actual);return;}
                if((x==100||x==300)&&y==100){currentGame=x==300?"other entry":"fixture entry";visits.add(currentGame);page="GAME";menuOpen=false;entries++;if(entries==driftOnEntry)actual.put("join_btn",true);configurationOpensAtEntry.add(configurationOpens);String p=tick+".000000 11 7 I Fixture: ";var snapshot=config();if(corruptHiddenVolume&&entries==3)snapshot.put("volume",99);entryLogs=p+"onGetGameCfg\n"+p+"getGameCfg success "+json.writeValueAsString(snapshot)+"\n"+p+"mg_common_game_load_percent {\"percent\":100,\"code\":0}\n";return;}
            }else if(page.equals("GAME")&&x==20&&y==20){page=delayedExitDumps>0?"EXITING":"LIST";return;}
            else if(page.equals("GAME")&&x==100&&y==20){menuOpen=true;menuTaps++;return;}
            else if(page.equals("CONFIG")){
                if(x==500&&y==40){if(!draft.equals(actual)){actual.clear();actual.putAll(draft);commits++;if(commits==1&&disturbAfterCommitField!=null)actual.put(disturbAfterCommitField,true);}page="LIST";if(gate!=null)gate.hit("FIRST_COMMIT");return;}
                if(x==400&&y==40){page="LIST";return;}
                for(int i=0;i<VisibilityEvidence.FIELDS.size();i++)if(y==120+i*100&&(x==200||x==300)){
                    String field=VisibilityEvidence.FIELDS.get(i);boolean next=x==200;
                    if(!draft.get(field).equals(next)){
                        if(rejectRestoration&&commits>0&&next)throw new IllegalStateException("fixture restoration tap rejected");
                        if(configurationChanges==0){try(var runs=Files.list(root())){Path run=runs.findFirst().orElseThrow();var saved=json.readTree(Files.readString(run.resolve("run.json")));intentBeforeFirstChange=saved.path("restoration").asText().equals("PENDING")&&saved.path("originalSettings").isObject()&&saved.path("originalConfig").isObject();}}
                        draft.put(field,next);configurationChanges++;changedFields.add(field);if(gate!=null)gate.hit("FIRST_CHANGE");
                    }return;
                }
            }
            throw new IllegalStateException("fixture unexpected coordinate for "+page);
        }
        String xml(){
            StringBuilder b=new StringBuilder("<hierarchy><node package=\"example.fixture\">");
            if(page.equals("LIST")){b.append(node("游戏配置",90,30,110,50)).append(node("fixture entry",90,90,110,110)).append(node("other entry",290,90,310,110));}
            else if(page.equals("GAME")||page.equals("EXITING")){
                b.append("<node package='example.fixture' resource-id='example.fixture:id/fixture_board'/>");
                b.append("<node package='example.fixture' resource-id='example.fixture:id/fixture_exit' clickable='true' enabled='true' bounds='[10,10][30,30]'/>");
                if(page.equals("EXITING")&&--delayedExitDumps<=0)page="LIST";
            }
            else if(page.equals("CONFIG")){
                b.append(node("OK",490,30,510,50)).append(node("Cancle",390,30,410,50));
                for(int i=0;i<VisibilityEvidence.FIELDS.size();i++){String field=VisibilityEvidence.FIELDS.get(i);int y=120+i*100;
                    b.append("<node>").append(node(field,20,y-50,300,y-30)).append("</node><node>").append(node("hide",20,y-10,80,y+10));
                    b.append(radio("true",draft.get(field),200,y)).append(radio("false",!draft.get(field),300,y)).append("</node>");
                }
            }
            return b.append("</node></hierarchy>").toString();
        }
        String node(String text,int x1,int y1,int x2,int y2){return "<node text=\""+text+"\" bounds=\"["+x1+","+y1+"]["+x2+","+y2+"]\"/>";}
        String radio(String value,boolean checked,int x,int y){return "<node class=\"android.widget.RadioButton\" text=\""+value+"\" checked=\""+checked+"\" bounds=\"["+(x-10)+","+(y-10)+"]["+(x+10)+","+(y+10)+"]\"/>";}
    }
}
