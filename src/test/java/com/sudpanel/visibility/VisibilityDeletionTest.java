package com.sudpanel.visibility;
import com.fasterxml.jackson.databind.*;
import com.sudpanel.adb.AdbClient;
import com.sudpanel.backup.MaintenanceActivity;
import com.sudpanel.config.AppProperties;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.test.util.ReflectionTestUtils;
import java.nio.file.*;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
class VisibilityDeletionTest {
 @TempDir Path dir;
 ObjectMapper json=new ObjectMapper();AdbClient adb=mock(AdbClient.class);
 Path root(){return dir.resolve("data/screenshots/ui-visibility");}
 String seed(String restoration,String cleanup)throws Exception{
  String id=UUID.randomUUID().toString();Path folder=root().resolve(id);Files.createDirectories(folder);
  var n=json.createObjectNode();n.put("id",id).put("revision",7).put("status","COMPLETED").put("restoration",restoration).put("startedAt","2026-11-06T00:00:00Z");
  if(cleanup!=null)n.put("sceneCleanup",cleanup);n.putArray("results");
  Files.writeString(folder.resolve("run.json"),n.toString());Files.writeString(folder.resolve("evidence.log"),"fixture evidence");
  Files.createDirectory(folder.resolve("nested"));Files.writeString(folder.resolve("nested/config.json"),"{}");return id;
 }
 @SuppressWarnings("unchecked") VisibilityService service(){
  var p=mock(AppProperties.class);when(p.dbPath()).thenReturn(dir.resolve("data/fixture.db").toString());when(p.resourceIdFile()).thenReturn(dir.resolve("config/resource-ids.properties").toString());
  var db=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("data/fixture.db")));db.execute("CREATE TABLE IF NOT EXISTS walkthrough_run(status TEXT)");
  return new VisibilityService(adb,json,p,mock(ObjectProvider.class),db);
 }
 @Test void removesOnlySelectedRecordAndEvidenceWithoutResurrectingOnRestart()throws Exception{
  String a=seed("RESTORED","VERIFIED"),b=seed("NOT_NEEDED",null);var s=service();
  var result=s.delete(a,7);assertTrue(result.deleted());assertFalse(result.cleanupPending());
  assertFalse(Files.exists(root().resolve(a)));assertTrue(Files.exists(root().resolve(b).resolve("evidence.log")));
  assertEquals(1,s.list().size());assertEquals(b,s.list().getFirst().path("id").asText());
  assertTrue(s.delete(a,7).deleted());assertEquals(1,service().list().size());verifyNoInteractions(adb);
 }
 @Test void staleRevisionAndActiveOwnerCannotDelete()throws Exception{
  String id=seed("RESTORED","VERIFIED");var s=service();
  assertThrows(IllegalStateException.class,()->s.delete(id,6));assertTrue(Files.exists(root().resolve(id)));
  ReflectionTestUtils.setField(s,"activeId",id);
  assertThrows(IllegalStateException.class,()->s.delete(id,7));assertTrue(Files.exists(root().resolve(id)));verifyNoInteractions(adb);
 }
 @Test void restorationAndRoomRecoveryEvidenceCannotBeDeleted()throws Exception{
  for(String state:List.of("PENDING","FAILED")){
   String restore=seed(state,"VERIFIED"),room=seed("RESTORED",state);var s=service();
   assertThrows(IllegalStateException.class,()->s.delete(restore,7));assertThrows(IllegalStateException.class,()->s.delete(room,7));
   assertTrue(Files.exists(root().resolve(restore).resolve("run.json")));assertTrue(Files.exists(root().resolve(room).resolve("run.json")));
  }
 }
 @Test void neverFollowsEvidenceSymlinksOutsideTheRecord()throws Exception{
  String id=seed("RESTORED","VERIFIED");Path outside=dir.resolve("private.txt");Files.writeString(outside,"keep");
  Files.createSymbolicLink(root().resolve(id).resolve("link"),outside);
  assertFalse(service().delete(id,7).cleanupPending());assertEquals("keep",Files.readString(outside));
 }
 @Test void substitutedDirectoryLinkIsRejected()throws Exception{
  String id=seed("RESTORED","VERIFIED");var s=service();Path original=root().resolve(id),moved=root().resolve("held");
  Files.move(original,moved);Files.createSymbolicLink(original,moved);
  assertThrows(IllegalStateException.class,()->s.delete(id,7));assertTrue(Files.exists(moved.resolve("run.json")));
  assertThrows(IllegalArgumentException.class,()->s.delete("../held",7));
 }
 @Test void controllerRequiresConfirmationAndLocalOrigin()throws Exception{
  var s=mock(VisibilityService.class);var c=new VisibilityController(s);var r=new MockHttpServletRequest("DELETE","/api/visibility/runs/fixture");
  r.setRemoteAddr("127.0.0.1");r.setServerName("127.0.0.1");r.setServerPort(18799);r.setScheme("http");
  assertThrows(IllegalArgumentException.class,()->c.delete(UUID.randomUUID().toString(),new VisibilityController.DeleteRecord(7,false),r));
  r.addHeader("Origin","https://example.invalid");
  assertThrows(org.springframework.web.server.ResponseStatusException.class,()->c.delete(UUID.randomUUID().toString(),new VisibilityController.DeleteRecord(7,true),r));
  verifyNoInteractions(s);
 }
}
