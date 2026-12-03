import javafx.application.Platform;
import javafx.embed.swing.JFXPanel;
import javafx.scene.media.Media;
import javafx.scene.media.MediaPlayer;
import javafx.util.Duration;
import java.io.File;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.swing.SwingUtilities;
import javax.swing.JFrame;
import javafx.scene.Scene;
import javafx.scene.layout.StackPane;
import javafx.scene.media.MediaView;

/** Synthetic file only. Decode, advance, seek; muted and no user workspace. */
class DesktopVideoCanary {
    public static void main(String[] args) throws Exception {
        CountDownLatch done = new CountDownLatch(1);
        AtomicBoolean passed = new AtomicBoolean(false);
        JFXPanel[] host = new JFXPanel[1];
        SwingUtilities.invokeAndWait(() -> {
            host[0] = new JFXPanel();
            JFrame frame = new JFrame("Tiller synthetic video QC");
            frame.add(host[0]);frame.setSize(400,300);frame.setVisible(true);
        });
        Platform.runLater(() -> {
            try {
                Media media = new Media(new File(args[0]).toURI().toString());
                MediaPlayer player = new MediaPlayer(media);
                host[0].setScene(new Scene(new StackPane(new MediaView(player)),400,300));
                player.setMute(true);
                Runnable fail = () -> {System.out.println("Decoder failure: " + player.getError()); player.dispose(); done.countDown();};
                media.setOnError(fail); player.setOnError(fail);
                player.setOnReady(() -> {
                    System.out.println("Ready: " + media.getWidth() + "x" + media.getHeight());
                    player.play();
                });
                AtomicBoolean sought = new AtomicBoolean(false);
                player.currentTimeProperty().addListener((o, old, value) -> {
                    if (value.toSeconds() > .2 && sought.compareAndSet(false,true)) player.seek(Duration.seconds(1));
                    if (value.toSeconds() > 1.2 && passed.compareAndSet(false,true)) {
                        player.pause(); player.dispose(); done.countDown();
                    }
                });
            } catch(Throwable ex) {System.out.println(ex.getClass().getName()+": "+ex.getMessage());done.countDown();}
        });
        boolean finished = done.await(25,TimeUnit.SECONDS);
        System.out.println("PLAYBACK_SEEK_PASS=" + (finished && passed.get()));
        System.exit(finished && passed.get() ? 0 : 1);
    }
}
