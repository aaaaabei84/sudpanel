package com.sudpanel.visibility;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sudpanel.adb.*;
import com.sudpanel.config.AppProperties;
import com.sudpanel.perf.PerfDeviceLayout;
import com.sudpanel.walkthrough.UiActionGuard;
import java.nio.file.*;
import java.awt.image.BufferedImage;
import java.util.*;
import java.util.concurrent.*;
import javax.imageio.ImageIO;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.mock.web.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class VisibilityCalibrationTest {
 @TempDir Path dir;final ObjectMapper json=new ObjectMapper();
 AdbClient adb;VisibilityCalibration service;JdbcTemplate db;int rotation;boolean foreground=true;Path base;
 @BeforeEach void setup()throws Exception{
  adb=mock(AdbClient.class);db=new JdbcTemplate(new DriverManagerDataSource("jdbc:sqlite:"+dir.resolve("test.db")));
  db.execute("CREATE TABLE perf_game(id INTEGER PRIMARY KEY,name TEXT)");db.update("INSERT INTO perf_game VALUES(1,'base'),(2,'other')");
  base=dir.resolve("ui-visibility.json");
  Files.writeString(base,json.writeValueAsString(new VisibilityDevice.Profile("base","base","test.app","phone",640,900,
   Map.of("exit",new VisibilityDevice.Point(600,70),"debug",new VisibilityDevice.Point(500,70),"join",new VisibilityDevice.Point(300,600),"ready",new VisibilityDevice.Point(400,600),"settings",new VisibilityDevice.Point(550,700),"gameSettings",new VisibilityDevice.Point(560,710)),0,0)));
  var props=json.convertValue(Map.of("resourceIdFile",dir.resolve("ids.properties").toString(),"dbPath",dir.resolve("test.db").toString()),AppProperties.class);
  service=new VisibilityCalibration(adb,json,db,props);
  when(adb.devices()).thenReturn(List.of(new Device<>("phone","device","fixture")));
  when(adb.shell(eq("phone"),anyString(),eq(10L))).thenAnswer(c->new AdbClient.ExecResult(0,c.getArgument(1).equals("dumpsys window")?(foreground?"mCurrentFocus=Window{test.app/Main}":"mCurrentFocus=Window{other.app/Main}"):"fixture\nPhysical size: 640x900\nSurfaceOrientation: "+rotation,""));
  when(adb.screencap(eq("phone"),anyString())).thenAnswer(c->{ImageIO.write(new BufferedImage(640,900,BufferedImage.TYPE_INT_RGB),"png",Path.of((String)c.getArgument(1)).toFile());return true;});
  when(adb.raw(anyList())).thenReturn(new AdbClient.ExecResult(0,"",""));
 }
 VisibilityCalibration.Capture capture(long game,String role){return service.capture(new VisibilityCalibration.CaptureInput(game,"phone",role));}
 VisibilityCalibration.PointInput point(VisibilityCalibration.Capture c,int x,int y){return new VisibilityCalibration.PointInput(c.id(),x,y);}
 @Test void twoEntrancesPersistSeparatelyWithoutChangingBase()throws Exception{
  byte[] original=Files.readAllBytes(base);var hall=capture(1,"settings");
  assertTrue(hall.image().startsWith("data:image/png;base64,"));verify(adb,never()).raw(anyList());
  service.save(point(hall,100,200));var playing=capture(1,"gameSettings");service.save(point(playing,450,600));
  var saved=service.view(1);assertEquals(new VisibilityDevice.Point(100,200),saved.points().get("settings"));
  assertEquals(new VisibilityDevice.Point(450,600),saved.points().get("gameSettings"));assertEquals(0,saved.rotation());
  assertArrayEquals(original,Files.readAllBytes(base));
  var p=json.readValue(Files.readString(dir.resolve("ui-visibility-1.json")),VisibilityDevice.Profile.class);
  assertEquals(new VisibilityDevice.Point(300,600),p.points().get("join"));assertTrue(p.calibrationLayout().known());
  assertEquals(saved,new VisibilityCalibration(adb,json,db,json.convertValue(Map.of("resourceIdFile",dir.resolve("ids.properties").toString()),AppProperties.class)).view(1));
 }
 @Test void otherGameNeverInheritsCanvasCoordinates()throws Exception{
  var c=capture(2,"settings");assertNull(c.point());service.save(point(c,80,120));
  var p=json.readValue(Files.readString(dir.resolve("ui-visibility-2.json")),VisibilityDevice.Profile.class);
  assertEquals(Set.of("exit","debug","settings"),p.points().keySet());assertEquals("other",p.entryText());
  assertEquals(new VisibilityDevice.Point(550,700),service.view(1).points().get("settings"));
 }
 @Test void trialSendsExactlyOneTapAndDoesNotSave()throws Exception{
  var c=capture(1,"gameSettings");assertTrue(service.tryPoint(point(c,123,456)).get("sent"));
  verify(adb,times(1)).raw(List.of("-s","phone","shell","input","tap","123","456"));
  assertFalse(Files.exists(dir.resolve("ui-visibility-1.json")));service.save(point(c,123,456));verify(adb,times(1)).raw(anyList());
 }
 @Test void staleScreenshotAndChangedLayoutCannotOverwriteOrTap(){
  var first=capture(1,"settings");var second=capture(1,"gameSettings");service.save(point(first,60,70));
  assertThrows(IllegalStateException.class,()->service.save(point(second,80,90)));
  var current=capture(1,"gameSettings");rotation=2;
  assertThrows(IllegalStateException.class,()->service.tryPoint(point(current,80,90)));
  assertThrows(IllegalStateException.class,()->service.save(point(current,80,90)));verify(adb,never()).raw(anyList());
 }
 @Test void invalidPointDeviceRoleAndForeignAppAreRejected(){
  assertThrows(IllegalArgumentException.class,()->capture(1,"exit"));
  assertThrows(IllegalArgumentException.class,()->service.capture(new VisibilityCalibration.CaptureInput(1L,"other-phone","settings")));
  var c=capture(1,"settings");
  for(var p:List.of(point(c,-1,0),point(c,640,0),point(c,0,900),new VisibilityCalibration.PointInput(c.id(),null,4)))
   assertThrows(IllegalArgumentException.class,()->service.tryPoint(p));
  assertThrows(IllegalStateException.class,()->service.tryPoint(new VisibilityCalibration.PointInput("missing",1,2)));
  foreground=false;assertThrows(IllegalStateException.class,()->service.save(point(c,5,5)));verify(adb,never()).raw(anyList());
 }
 @Test void executorRejectsSameSizeRotationChangeBeforeCoordinateTap()throws Exception{
  var p=new VisibilityDevice.Profile("base","base","test.app","phone",640,900,Map.of("settings",new VisibilityDevice.Point(100,200)),0,0,new PerfDeviceLayout("fixture",640,900,0));
  when(adb.raw(anyList())).thenReturn(new AdbClient.ExecResult(0,"mCurrentFocus=Window{test.app/Main}",""));
  rotation=2;var driver=new VisibilityDevice(adb,"phone",p,dir,()->{},s->{});
  assertTrue(assertThrows(IllegalStateException.class,()->driver.role("settings")).getMessage().contains("方向"));
  verify(adb,never()).tap(anyString(),anyInt(),anyInt());
 }
 @Test void symlinkProfileIsRejected()throws Exception{
  Files.createSymbolicLink(dir.resolve("ui-visibility-2.json"),base);
  assertThrows(IllegalStateException.class,()->capture(2,"settings"));assertThrows(IllegalStateException.class,()->service.view(2));
 }
 @Test void calibrationRequestExcludesConcurrentStart()throws Exception{
  var guard=new UiActionGuard();var entered=new CountDownLatch(1);var release=new CountDownLatch(1);
  try(var executor=Executors.newSingleThreadExecutor()){
   Future<?> active=executor.submit(()->{try{guard.doFilter(new MockHttpServletRequest("POST","/api/visibility/calibration/capture"),new MockHttpServletResponse(),(a,b)->{entered.countDown();try{release.await(5,TimeUnit.SECONDS);}catch(InterruptedException e){throw new RuntimeException(e);}});}catch(Exception e){throw new RuntimeException(e);}});
   assertTrue(entered.await(5,TimeUnit.SECONDS));var response=new MockHttpServletResponse();
   try{guard.doFilter(new MockHttpServletRequest("POST","/api/perf/runs"),response,(a,b)->fail("start must not pass"));}
   finally{release.countDown();}
   active.get(5,TimeUnit.SECONDS);assertEquals(409,response.getStatus());
  }
 }
 @Test void captureOwnsDeviceUntilItsShortOperationFinishes()throws Exception{
  db.execute("CREATE TABLE walkthrough_run(status TEXT)");
  var props=json.convertValue(Map.of("resourceIdFile",dir.resolve("ids.properties").toString(),"dbPath",dir.resolve("test.db").toString()),AppProperties.class);
  @SuppressWarnings("unchecked") org.springframework.beans.factory.ObjectProvider<com.sudpanel.backup.MaintenanceActivity> activities=mock(org.springframework.beans.factory.ObjectProvider.class);
  var owner=new VisibilityService(adb,json,props,activities,db);var captureService=mock(VisibilityCalibration.class);
  org.springframework.test.util.ReflectionTestUtils.setField(owner,"calibration",captureService);
  var entered=new CountDownLatch(1);var release=new CountDownLatch(1);
  when(captureService.capture(any())).thenAnswer(c->{entered.countDown();release.await(5,TimeUnit.SECONDS);return null;});
  try(var executor=Executors.newSingleThreadExecutor()){
   var task=executor.submit(()->owner.captureCalibration(new VisibilityCalibration.CaptureInput(1L,"phone","settings")));
   try{assertTrue(entered.await(5,TimeUnit.SECONDS));assertTrue(owner.hasExecutionOwner());}finally{release.countDown();}
   task.get(5,TimeUnit.SECONDS);assertFalse(owner.hasExecutionOwner());
  }
 }
 @Test void missingJoinCoordinateUsesOnlyRecognizableNativeGameButton()throws Exception{
  var parser=javax.xml.parsers.DocumentBuilderFactory.newInstance().newDocumentBuilder();
  var controls = new VisibilityDevice.NativeControls("fixture_board","fixture_exit");
  String button="<node package='test.app' class='android.widget.Button' enabled='true' clickable='true' text='加入游戏'/>";
  var d=parser.parse(new org.xml.sax.InputSource(new java.io.StringReader("<hierarchy><node resource-id='test.app:id/fixture_board'/>"+button+"</hierarchy>")));
  assertNotNull(VisibilityDevice.nativeJoin(d,"test.app",controls));assertNull(VisibilityDevice.nativeJoin(d,"other.app",controls));
  d=parser.parse(new org.xml.sax.InputSource(new java.io.StringReader("<hierarchy>"+button+"</hierarchy>")));
  assertNull(VisibilityDevice.nativeJoin(d,"test.app",controls));
 }
}
