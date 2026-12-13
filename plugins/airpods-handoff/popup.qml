import QtQuick
import QtQuick.Window

// Compact AirPods card: icon + caption on the left, three battery rings on the right.
// Data: json file (see airpods-handoff.py). Dismisses itself after 5s or on click.
Window {
    id: win
    width: 220; height: 75
    visible: true
    title: "AirPods Handoff"
    color: "transparent"
    flags: Qt.FramelessWindowHint | Qt.WindowStaysOnTopHint

    property var d: ({ caption: "", icon: "",
        left: {level: -1, charging: false}, right: {level: -1, charging: false},
        "case": {level: -1, charging: false} })

    Component.onCompleted: {
        var x = new XMLHttpRequest()
        x.open("GET", "file://__DATA__", false)
        x.send()
        try { d = JSON.parse(x.responseText) } catch (e) {}
    }
    Timer { interval: 5000; running: true; onTriggered: Qt.quit() }

    Rectangle {
        // designed at 440x150, shown at half size
        width: 440; height: 150
        scale: 0.5; transformOrigin: Item.TopLeft
        radius: 30
        color: Qt.rgba(0.09, 0.09, 0.11, 0.55)
        border.width: 1; border.color: Qt.rgba(1, 1, 1, 0.14)
        MouseArea { anchors.fill: parent; onClicked: Qt.quit() }

        Rectangle {   // 5s countdown hairline
            anchors { bottom: parent.bottom; left: parent.left; leftMargin: 30 }
            height: 2; radius: 1; color: Qt.rgba(1, 1, 1, 0.18); width: 0
            NumberAnimation on width { from: 380; to: 0; duration: 5000; running: true }
        }

        // left: icon + caption
        Column {
            anchors { left: parent.left; leftMargin: 28; verticalCenter: parent.verticalCenter }
            spacing: 8
            Image {
                anchors.horizontalCenter: parent.horizontalCenter
                source: d.icon ? "file://" + d.icon : ""
                sourceSize.width: 360
                width: 110; height: 78; fillMode: Image.PreserveAspectFit
            }
            Text {
                anchors.horizontalCenter: parent.horizontalCenter
                text: d.caption; color: Qt.rgba(1, 1, 1, 0.7)
                font.pixelSize: 13; font.weight: Font.Medium
            }
        }

        // right: three rings
        Row {
            anchors { right: parent.right; rightMargin: 28; verticalCenter: parent.verticalCenter }
            spacing: 16
            Repeater {
                model: ["left", "case", "right"]
                delegate: Column {
                    property var p: d[modelData] || ({level: -1, charging: false})
                    spacing: 6
                    Item {
                        width: 72; height: 72
                        Canvas {
                            anchors.fill: parent
                            property real lv: p.level
                            property bool chg: p.charging
                            onLvChanged: requestPaint()
                            onChgChanged: requestPaint()
                            onPaint: {
                                var c = getContext("2d"); c.reset()
                                c.lineWidth = 5.5; c.lineCap = "round"
                                c.strokeStyle = "rgba(255,255,255,0.14)"
                                c.beginPath(); c.arc(36, 36, 31, 0, 2 * Math.PI); c.stroke()
                                if (lv < 0) return
                                c.strokeStyle = chg ? "#30d158" : (lv <= 20 ? "#ff453a" : "#f2f2f4")
                                c.beginPath()
                                c.arc(36, 36, 31, -Math.PI / 2, -Math.PI / 2 + 2 * Math.PI * lv / 100)
                                c.stroke()
                            }
                        }
                        Text { anchors.centerIn: parent; text: p.level >= 0 ? p.level : "–"
                               color: "white"; font.pixelSize: 21; font.weight: Font.DemiBold }
                    }
                    Text {
                        anchors.horizontalCenter: parent.horizontalCenter
                        text: modelData === "case" ? "C" : modelData === "left" ? "L" : "R"
                        color: Qt.rgba(1, 1, 1, 0.55); font.pixelSize: 11; font.weight: Font.Medium
                    }
                }
            }
        }
    }
}
